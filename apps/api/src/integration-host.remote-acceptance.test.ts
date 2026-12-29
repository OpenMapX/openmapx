/**
 * Offline acceptance against the pinned installed bundle. Set
 * OPENMAPX_TEST_EXTENSION_DIR to a directory with extension.json and oc.tgz.
 * Neither file is fetched or committed. Intercept only DNS and the socket
 * transport, after the host's public destination and operation checks.
 */
import "./test/integration-http";

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createChargingSiteOrchestrator } from "@integrations/ev-charging/orchestrator.js";
import type { RoadConditionsProvider } from "@openmapx/integration-framework";
import { createMockIntegrationContext } from "@openmapx/integration-framework/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIntegrationHostTestApp } from "./__tests__/support/integration-host-environment";
import {
  getIntegration,
  getIntegrationProviders,
  getIntegrationsByDomain,
  initIntegrations,
  reloadIntegrations,
  setInstalledIntegrationResolver,
  setIntegrationSourcesChangedHook,
  shutdownIntegrations,
} from "./integration-host";
import {
  bindProviderAccess,
  getGatedRequestIds,
  getProviderSourceExclusions,
  invalidateDataUsePolicy,
  providerSettingsPreview,
  refreshDataUsePolicy,
} from "./services/data-use-policy";
import { setRemoteOwnerResolver } from "./services/installed-remote";
import * as vault from "./services/remote-binding-credentials";
import { remoteBindingsSchema } from "./services/remote-service-binding";
import { authenticatedRemote, remoteFailure } from "./services/remote-sessions";
import { getSecret } from "./services/secrets";
import { getServiceRegistry, resolveRequiresForIntegration } from "./services/service-registry";

const settings = vi.hoisted(() => ({ values: {} as Record<string, unknown> }));
vi.mock("./services/settings", () => ({
  settingDefinition: (key: string) => key,
  settingFromEnvironment: () => undefined,
  resolveSettingValues: async () => structuredClone(settings.values),
}));
const fixture = process.env.OPENMAPX_TEST_EXTENSION_DIR;
const repo = resolve(import.meta.dirname, "../../..");
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const id = "openconditions";
const service = "openconditions-ingest";
const managed = "http://openconditions-ingest:3001";
const remote = "https://conditions.example.org:8443/v1";
const token = "synthetic-local-secret";

function declaration(access: "anonymous" | "proxy" = "anonymous") {
  const guide = readFileSync(join(repo, "docs/docs/guides/openconditions.md"), "utf8");
  const examples = [...guide.matchAll(/^```json\n([\s\S]*?)\n```/gm)];
  const block = examples.find(
    (match) => match[1]?.includes('"remoteEndpoint"') && match[1].includes('"extensionId"'),
  );
  if (!block?.[1]) throw new Error("Missing documented binding");
  const bindings = JSON.parse(block[1]);
  if (access === "anonymous") return bindings;
  const proxy = examples.find((match) => match[1]?.includes('"proxy-bearer"'));
  if (!proxy?.[1]) throw new Error("Missing documented proxy settings");
  return [{ ...bindings[0], ...JSON.parse(proxy[1]) }];
}

// jsonb stores short object keys before long ones. Exercise that round trip
// independently of the order in which the guide lists the query parameters.
function asJsonb(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(asJsonb);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => a.length - b.length || Buffer.compare(Buffer.from(a), Buffer.from(b)))
      .map(([k, v]) => [k, asJsonb(v)]),
  );
}

function install(root: string) {
  if (!fixture) throw new Error("Missing extension fixture directory");
  const pin = JSON.parse(readFileSync(join(repo, "scripts/ci/extension-acceptance.json"), "utf8"))
    .extensions[id];
  const manifest = readFileSync(join(fixture, "extension.json"));
  expect(digest(manifest)).toBe(pin.manifestSha256);
  const extension = JSON.parse(manifest.toString());
  expect(extension).toMatchObject({ id, version: pin.version });
  const bytes = readFileSync(join(fixture, "oc.tgz"));
  expect(digest(bytes)).toBe(
    extension.integrations.find((child: { id: string }) => child.id === id)?.sha256,
  );
  const files = [
    "LICENSE",
    "dist/backend/index.mjs",
    "manifest.json",
    "openmapx-artifact.json",
    "strings/de.json",
    "strings/en.json",
  ].map((path) => {
    const content = execFileSync("tar", ["-xzOf", "-", path], { input: bytes });
    const file = join(root, id, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    return { path, sha256: digest(content) };
  });
  const owns = (parent: string, child: string) => parent === extension.id && child === id;
  setInstalledIntegrationResolver(
    async () => [{ integrationId: id, extensionId: extension.id, files }],
    async (parent, child) => owns(parent, child),
  );
  setRemoteOwnerResolver((parent, child) =>
    owns(parent, child) ? { version: extension.version, revision: "installed-1" } : null,
  );
}

const licensing = {
  version: 1,
  bindings: [
    {
      scope: "data",
      subject: "Road observations",
      license: { kind: "spdx", expression: "CC0-1.0" },
    },
  ],
};
const source = {
  id: "sample-roads",
  name: "Municipal roads",
  domain: "roads",
  homepage: "https://publisher.example.org",
  privacyUrl: "https://publisher.example.org/privacy",
  country: "DE",
  restricted: false,
  attribution: "Municipal roads",
  licensing,
  rights: { display: true, commercialUse: true, redistribution: true, derivedRedistribution: true },
};
const event = {
  id: "oc:situation:sample-roads:1",
  kind: "closure",
  type: "road_closed",
  location: { geometry: { type: "Point", coordinates: [8, 52] } },
  provenance: {
    sourceId: source.id,
    origin: "feed",
    attribution: { provider: source.name, url: source.homepage, licensing },
  },
  validity: { status: "active" },
  freshness: { fetchedAt: "2026-01-01T00:00:00Z" },
};

function makeNetwork() {
  const requests: { url: URL; headers: Headers }[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push({ url, headers: new Headers(init?.headers) });
    if (url.pathname.endsWith("/sources"))
      return Response.json({ scope: "public", sources: [source] });
    if (url.pathname.endsWith("/status")) return Response.json({ ok: true });
    if (url.pathname.endsWith("/situations"))
      return Response.json({ records: [event], next: null });
    if (url.pathname.endsWith("/segments/conditions.json"))
      return Response.json({ schema_version: 2, complete: true, conditions: [] });
    throw new Error("Unexpected request");
  });
  vi.stubGlobal("fetch", fetch);
  return { requests, fetch, paths: () => requests.map((r) => r.url.pathname) };
}

it.each(["anonymous", "proxy"] as const)(
  "documents a valid %s declaration for the pinned extension",
  (access) => {
    const pin = JSON.parse(readFileSync(join(repo, "scripts/ci/extension-acceptance.json"), "utf8"))
      .extensions[id];
    const bindings = remoteBindingsSchema.parse(declaration(access));
    expect(bindings).toEqual([
      expect.objectContaining({
        extensionId: id,
        integrationId: id,
        version: pin.version,
        schemaVersion: access === "proxy" ? 2 : 1,
      }),
    ]);
  },
);

describe.skipIf(!fixture)("pinned installed service through the host", () => {
  let root: string;
  let network: ReturnType<typeof makeNetwork>;
  let app: ReturnType<typeof createIntegrationHostTestApp>;
  let unbind: () => void;
  const provider = () => {
    const [roads] = getIntegrationProviders<RoadConditionsProvider>(id, "road-conditions");
    if (!roads) throw new Error("No road provider");
    return roads;
  };
  const states = new Map<string, { generation: string; unreadable: boolean }>();
  const preview = () => providerSettingsPreview(settings.values, undefined, states);
  const approve = async (...purposes: string[]) => {
    const grants = purposes.map(
      (p) => preview().choices.find((c) => c.id === `remote.${id}.${p}`)?.code,
    );
    expect(grants.every(Boolean)).toBe(true);
    settings.values["dataUse.approvedSources"] = grants.join(",");
    invalidateDataUsePolicy();
    await refreshDataUsePolicy();
  };
  const start = async (endpoint: string, local: boolean) => {
    vi.stubEnv("INTEGRATION_OPENCONDITIONS_REMOTE_ENDPOINT", endpoint);
    vi.stubEnv("INTEGRATION_OPENCONDITIONS_OPERATOR_TOKEN", undefined);
    vi.mocked(getSecret).mockResolvedValue(token);
    vi.mocked(getServiceRegistry).mockReturnValue({
      list: () => (local ? [{ manifest: { id: service }, extension: { id } }] : []),
    } as ReturnType<typeof getServiceRegistry>);
    vi.mocked(resolveRequiresForIntegration).mockReturnValue(
      local ? new Map([[service, { serviceId: service, enabled: true, url: managed }]]) : new Map(),
    );
    app = createIntegrationHostTestApp();
    await initIntegrations(app, [{ directory: root, isBuiltIn: false }]);
    const loaded = getIntegration(id);
    expect(loaded?.loadError).toBeUndefined();
    expect(loaded).toMatchObject({
      enabled: true,
      loadState: "loaded",
      isBuiltIn: false,
      manifest: { version: "0.11.0", runtimeDataSources: true },
    });
    await refreshDataUsePolicy();
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "openmapx-remote-test-"));
    vi.stubEnv("OPENMAPX_INTEGRATION_CODE_CACHE_DIR", join(root, "cache"));
    install(root);
    settings.values = {
      "dataUse.localQueriesOnly": false,
      "dataUse.allowGreyArea": false,
      "dataUse.allowNonCommercial": false,
      "dataUse.approvedSources": "",
      "dataUse.remoteBindings": declaration(),
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    network = makeNetwork();
    unbind = bindProviderAccess();
    setIntegrationSourcesChangedHook(() => {
      invalidateDataUsePolicy();
      void refreshDataUsePolicy();
    });
  });
  afterEach(async () => {
    states.clear();
    await shutdownIntegrations();
    await app?.close();
    setIntegrationSourcesChangedHook(() => {});
    unbind?.();
    setInstalledIntegrationResolver(null);
    setRemoteOwnerResolver(undefined);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.mocked(getSecret).mockClear();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  });
  it("keeps a private proxy separate from local operator access through rotation", async () => {
    settings.values["dataUse.remoteBindings"] = declaration("proxy");
    let key = "";
    vi.spyOn(vault, "credentialStates").mockImplementation(async (bindings) => {
      for (const binding of bindings) key = binding.bindingKey;
      return states;
    });
    const read = vi.spyOn(vault, "readForDispatch").mockResolvedValue("proxy-only");
    await start("https://10.2.3.4:8443/v1", true);
    expect(preview().choices).toHaveLength(0);
    expect(key).not.toBe("");
    states.set(key, { generation: "first", unreadable: false });
    await refreshDataUsePolicy();
    expect(network.requests).toHaveLength(0);
    await approve("discover", "query");
    await vi.advanceTimersByTimeAsync(30_001);
    expect(await provider().getEvents([7, 51, 9, 53])).toMatchObject([{ id: event.id }]);
    expect(network.requests).toHaveLength(3);
    for (const request of network.requests) {
      expect(request.url.origin).toBe("https://10.2.3.4:8443");
      expect(request.headers.get("authorization")).toBe("Bearer proxy-only");
    }
    expect(read).toHaveBeenCalledWith(key, "first");
    expect(vi.mocked(getSecret)).not.toHaveBeenCalledWith(id, "operatorToken");
    const owner = getIntegration(id);
    if (!owner) throw Error("missing provider");
    const session = authenticatedRemote(owner);
    expect(session).toBeDefined();
    session?.report("response");
    expect(remoteFailure(owner, key, "first")).toBe("response");
    await vi.advanceTimersByTimeAsync(300_001);
    expect(remoteFailure(owner, key, "first")).toBeUndefined();
    const count = network.requests.length;
    expect(count).toBeGreaterThan(3);
    expect(session?.lifetime.aborted).toBe(false);
    states.set(key, { generation: "second", unreadable: false });
    await refreshDataUsePolicy();
    expect(preview().approved).toHaveLength(0);
    await expect(provider().getEvents([7, 51, 9, 53])).rejects.toThrow();
    expect(network.requests).toHaveLength(count);
    expect(session?.lifetime.aborted).toBe(true);
  });
  it("without either service makes no requests and reports unconfigured", async () => {
    await start("", false);
    expect(await getIntegration(id)?.customHealthCheck?.()).toMatchObject({
      status: "unconfigured",
    });
    expect(network.requests).toEqual([]);
    expect(getIntegrationProviders(id, "road-conditions")).toEqual([]);
  });
  it("keeps local requests with the managed service", async () => {
    await start("", true);
    expect(network.paths()).toEqual(["/sources"]);
    expect(await provider().getEvents([7, 51, 9, 53])).toMatchObject([{ id: event.id }]);
    expect(network.requests.map((r) => r.url.origin)).toEqual([managed, managed, managed]);
    for (const request of network.requests)
      expect(request.headers.get("authorization")).toBe(`Bearer ${token}`);
  });
  it("keeps the approved operations stable across JSONB key ordering", async () => {
    await start(remote, false);
    await approve("discover", "query");
    const before = preview();
    expect(before.approved).toHaveLength(2);
    settings.values["dataUse.remoteBindings"] = asJsonb(declaration());
    expect(preview()).toEqual(before);
    await refreshDataUsePolicy();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(network.paths()).toEqual(["/v1/sources"]);
    expect(await provider().getEvents([7, 51, 9, 53])).toMatchObject([{ id: event.id }]);
  });
  it("discovers without a publisher grant, then retrieves the credited event", async () => {
    await start(remote, false);
    expect(network.requests).toEqual([]);
    expect(preview().choices).toHaveLength(3);
    expect(await getIntegration(id)?.customHealthCheck?.()).toMatchObject({ status: "down" });
    expect(network.requests).toEqual([]);
    await approve("discover");
    await vi.advanceTimersByTimeAsync(30_001);
    expect(network.paths()).toEqual(["/v1/sources"]);
    expect(getIntegration(id)?.manifest.dataSources).toMatchObject([{ sourceId: source.id }]);
    await expect(provider().getEvents([7, 51, 9, 53])).rejects.toThrow();
    expect(network.paths()).toEqual(["/v1/sources"]);
    await approve("discover", "query");
    const events = await provider().getEvents([7, 51, 9, 53]);
    expect(events).toMatchObject([
      {
        id: event.id,
        source: source.id,
        contributors: [{ sourceId: source.id, name: source.name }],
      },
    ]);
    expect(network.paths()).toEqual([
      "/v1/sources",
      "/v1/situations",
      "/v1/segments/conditions.json",
    ]);
    expect(await getGatedRequestIds()).toContain(source.id);
    expect(JSON.stringify(preview())).not.toContain(token);
    expect(preview().recipients).toEqual([
      "remote.openconditions.discover",
      "remote.openconditions.query",
    ]);
    expect(network.requests[1]?.url.searchParams.get("bbox")).toBe("7,51,9,53");
    expect(vi.mocked(getSecret)).not.toHaveBeenCalledWith(id, "operatorToken");
    await approve("discover", "health");
    expect(await getIntegration(id)?.customHealthCheck?.()).toMatchObject({ status: "up" });
    await expect(provider().getEvents([7, 51, 9, 53])).rejects.toThrow();
    expect(network.paths().slice(3)).toEqual(["/v1/status"]);
    for (const { url, headers } of network.requests) {
      expect(url.origin).toBe(new URL(remote).origin);
      expect(headers.has("authorization")).toBe(false);
      expect(headers.has("cookie")).toBe(false);
    }
  });
  it("returns an approved service's charging sites without granting requests to the publisher", async () => {
    await start(remote, false);
    await approve("discover", "query");
    const publisher = {
      ...source,
      id: "sample-chargers",
      name: "Municipal chargers",
      attribution: "Municipal chargers",
      domain: "charging",
    };
    network.fetch.mockResolvedValueOnce(Response.json({ scope: "public", sources: [publisher] }));
    await vi.advanceTimersByTimeAsync(30_001);
    const charger = {
      id: "oc:feature:sample-chargers:1",
      kind: "charging_site",
      location: event.location,
      provenance: {
        sourceId: publisher.id,
        origin: "feed",
        attribution: { provider: publisher.name, url: publisher.homepage, licensing },
      },
    };
    const sites = createChargingSiteOrchestrator({
      ...createMockIntegrationContext(),
      getIntegrationsByDomain,
      getDisallowedSourceIds: getProviderSourceExclusions,
    });
    expect(await getGatedRequestIds()).toContain(publisher.id);
    network.fetch.mockResolvedValueOnce(Response.json({ records: [charger], next: null }));
    expect(await sites.search([7, 51, 9, 53])).toMatchObject({
      sites: [{ id: charger.id, sources: [publisher.id] }],
    });
    network.fetch.mockResolvedValueOnce(Response.json({ records: [charger], next: null }));
    expect(await sites.find(charger.id)).toMatchObject({ id: charger.id, sources: [publisher.id] });
    await approve("discover");
    expect(await getProviderSourceExclusions()).toContain(publisher.id);
    network.fetch.mockClear();
    expect(await sites.search([7, 51, 9, 53])).toMatchObject({ sites: [] });
    expect(network.fetch).not.toHaveBeenCalled();
  });

  it("keeps local-only and commercial-use policy effective after a grant", async () => {
    await start(remote, false);
    settings.values["dataUse.localQueriesOnly"] = true;
    await approve("discover", "query");
    await vi.advanceTimersByTimeAsync(30_001);
    expect(network.requests).toEqual([]);
    settings.values["dataUse.localQueriesOnly"] = false;
    await refreshDataUsePolicy();
    network.fetch.mockResolvedValueOnce(
      Response.json({
        scope: "public",
        sources: [{ ...source, rights: { ...source.rights, commercialUse: false } }],
      }),
    );
    await vi.advanceTimersByTimeAsync(30_001);
    expect(getIntegration(id)?.manifest.dataSources).toMatchObject([
      { sourceId: source.id, commercialUse: "no" },
    ]);
    await expect(provider().getEvents([7, 51, 9, 53])).rejects.toThrow();
    expect(network.fetch).toHaveBeenCalledTimes(1);
  });
  it("does not reclassify a remote catalogue as local when its binding disappears", async () => {
    await start(remote, true);
    await approve("discover", "query");
    await vi.advanceTimersByTimeAsync(30_001);
    expect(network.paths()).toEqual(["/v1/sources"]);
    expect(await getProviderSourceExclusions()).not.toContain(source.id);
    settings.values["dataUse.remoteBindings"] = [];
    await refreshDataUsePolicy();
    expect(await getProviderSourceExclusions()).toContain(source.id);
  });

  it("uses only the selected remote when local ingest coexists and blocks redirects", async () => {
    await start(remote, true);
    await approve("discover", "query");
    await vi.advanceTimersByTimeAsync(30_001);
    expect(network.paths()).toEqual(["/v1/sources"]);
    await provider().getEvents([7, 51, 9, 53]);
    expect(new Set(network.requests.map((r) => r.url.origin))).toEqual(
      new Set([new URL(remote).origin]),
    );
    network.fetch.mockResolvedValueOnce(Response.redirect(`${remote}/sources`));
    await expect(provider().getEvents([7, 51, 9, 53])).rejects.toThrow();
    expect(network.fetch).toHaveBeenCalledTimes(4);
    expect(network.paths()).toHaveLength(3);
  });
  it("rejects a stale page and stops pagination when approval is withdrawn", async () => {
    await start(remote, false);
    await approve("discover", "query");
    await vi.advanceTimersByTimeAsync(30_001);
    expect(network.paths()).toEqual(["/v1/sources"]);
    const page = Promise.withResolvers<Response>();
    const requested = Promise.withResolvers<void>();
    network.fetch.mockImplementationOnce(async () => {
      requested.resolve();
      return page.promise;
    });
    const pending = provider().getEvents([7, 51, 9, 53]);
    await requested.promise;
    await approve("discover");
    page.resolve(Response.json({ records: [event], next: "page-2" }));
    await expect(pending).rejects.toThrow();
    expect(network.fetch).toHaveBeenCalledTimes(2);
  });
  it("requires a fresh decision after the configured path changes on reload", async () => {
    await start(remote, false);
    await approve("discover", "query");
    await vi.advanceTimersByTimeAsync(30_001);
    expect(network.paths()).toEqual(["/v1/sources"]);
    vi.stubEnv("INTEGRATION_OPENCONDITIONS_REMOTE_ENDPOINT", `${remote}/archive`);
    await reloadIntegrations();
    await refreshDataUsePolicy();
    expect(preview().approved).toEqual([]);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(network.paths()).toEqual(["/v1/sources"]);
    await approve("discover", "query");
    await vi.advanceTimersByTimeAsync(30_001);
    expect(network.paths()).toEqual(["/v1/sources", "/v1/archive/sources"]);
    expect(await provider().getEvents([7, 51, 9, 53])).toMatchObject([{ id: event.id }]);
  });
  it("retries after a catalogue timeout and rediscovers on restart", async () => {
    await start(remote, false);
    await approve("discover", "query");
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 10_000 ? deadline.signal : nativeTimeout(ms),
    );
    let cancelled = false;
    network.fetch.mockImplementationOnce(
      async (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              cancelled = true;
              reject(init.signal?.reason);
            },
            { once: true },
          );
        }),
    );
    await vi.advanceTimersByTimeAsync(30_001);
    deadline.abort(new DOMException("Deadline", "TimeoutError"));
    await vi.advanceTimersByTimeAsync(1);
    expect(cancelled).toBe(true);
    await expect(provider().getEvents([7, 51, 9, 53])).rejects.toThrow(/source list/i);
    expect(network.requests).toEqual([]);
    vi.mocked(AbortSignal.timeout).mockRestore();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(network.paths()).toEqual(["/v1/sources"]);
    const previous = provider();
    await shutdownIntegrations();
    await app.close();
    await start(remote, false);
    await expect(previous.getEvents([7, 51, 9, 53])).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(network.paths()).toEqual(["/v1/sources", "/v1/sources"]);
    expect(await provider().getEvents([7, 51, 9, 53])).toMatchObject([{ id: event.id }]);
  });
});
