import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  remoteBindingsSchema,
  remoteOperation,
  resolveRemoteBinding,
} from "../remote-service-binding";

const installed = {
  extensionId: "weather-pack",
  integrationId: "reports",
  version: "1.2.0",
  revision: "install-1",
  files: [
    ["manifest.json", "a".repeat(64)],
    ["dist/backend/index.mjs", "b".repeat(64)],
  ],
  urlKeys: ["base"],
};
const declaration = {
  schemaVersion: 1,
  extensionId: "weather-pack",
  integrationId: "reports",
  version: "1.2.0",
  setting: "base",
  operations: [
    { purpose: "discover", path: "/sources", query: {} },
    { purpose: "health", path: "/status", query: {} },
    { purpose: "query", path: "/records/:id", query: { bbox: "bbox", limit: "integer" } },
  ],
};
const base = "https://reports.example.org:8443/public";
const resolve = (url = base, owner = installed) =>
  resolveRemoteBinding(owner, declaration, { base: url });
describe("verified remote service", () => {
  it("admits only stored reads for the acquisition parameter in the documented OpenConditions binding", () => {
    const guide = readFileSync(
      new URL("../../../../../docs/docs/guides/openconditions.md", import.meta.url),
      "utf8",
    );
    const example = [...guide.matchAll(/^```json\n([\s\S]*?)\n```/gm)].find(
      (m) => m[1]?.includes('"remoteEndpoint"') && m[1].includes('"extensionId"'),
    );
    const [spec] = JSON.parse(example?.[1] ?? "[]");
    const binding = resolveRemoteBinding(
      {
        ...installed,
        extensionId: "openconditions",
        integrationId: "openconditions",
        version: spec.version,
        urlKeys: ["remoteEndpoint"],
      },
      spec,
      { remoteEndpoint: base },
    );
    if (!binding) throw Error("missing documented OpenConditions binding");
    for (const path of ["/features", "/features/oc%3Afeature%3Axx%3A1", "/observations/latest"]) {
      const match = (query: string) =>
        remoteOperation(binding, new URL(base + path + query), {
          method: "GET",
          headers: new Headers(),
        });
      expect(match("?acquisition=stored"), path).toBe("query");
      expect(match("?acquisition=interactive")).toBeNull();
      expect(match("?acquisition=stored&acquireSource=xx")).toBeNull();
      expect(match("?acquisition=stored&acquisition=interactive")).toBeNull();
    }
    // A cursor is the publisher's own, whatever it holds. Each is passed on as it came.
    for (const cursor of [
      "oc:feature:xx:1",
      "closures:received:12",
      `sealed:${"Ab9_-".repeat(700)}`,
      "a later form|{}~",
    ]) {
      const url = new URL(`${base}/features?${new URLSearchParams({ cursor })}`);
      const facts = { method: "GET", headers: new Headers() };
      expect(remoteOperation(binding, url, facts), cursor).toBe("query");
      expect(url.searchParams.get("cursor")).toBe(cursor);
    }
  });

  it("only binds a static source to its own installed version and reviewed GET operations", () => {
    const owner = { ...installed, staticSources: ["forecast"] };
    const spec = {
      schemaVersion: 1,
      extensionId: installed.extensionId,
      integrationId: installed.integrationId,
      version: installed.version,
      sourceId: "forecast",
      origin: "https://forecast.example.org",
      operations: [{ purpose: "query", path: "/weather", query: { lat: "number" } }],
    };
    const binding = resolveRemoteBinding(owner, spec, {});
    expect(binding?.sourceId).toBe("forecast");
    expect(resolveRemoteBinding(installed, spec, {})).toBeNull();
    expect(resolveRemoteBinding(owner, declaration, { base })).toBeNull();
    for (const change of [
      { sourceId: "another" },
      { extensionId: null },
      { extensionId: "another" },
      { version: "2.0.0" },
      { setting: "base" },
      { operations: declaration.operations },
      { origin: "https://forecast.example.org/other" },
      { origin: "https://127.0.0.1" },
      { origin: "https://api.overpass.ch" },
      { origin: "https://api.transitous.org" },
      { origin: "https://api.maptiler.com" },
      { origin: "https://api-v3.mbta.com" },
      { origin: "https://upload.mangrove.reviews" },
      { origin: "https://router.project-osrm.org" },
    ])
      expect(resolveRemoteBinding(owner, { ...spec, ...change }, {})).toBeNull();
  });
  it("binds only the selected installation, file set and non-secret HTTPS setting", () => {
    const binding = resolve();
    expect(binding?.base).toBe(base);
    expect(resolve(base, { ...installed, version: "2.0.0" })).toBeNull();
    expect(resolve(base, { ...installed, urlKeys: [] })).toBeNull();
    expect(resolve(base, { ...installed, extensionId: "other" })).toBeNull();
    expect(
      resolve(base, { ...installed, files: [["manifest.json", "c".repeat(64)]] })?.identity,
    ).not.toEqual(binding?.identity);
    for (const invalid of [
      "http://example.org",
      "https://127.0.0.1",
      "https://[::1]",
      "https://user@a.example",
      "https://a.example/../path",
      base + "/%2e%2e/",
      base + "#fragment",
      base + "?token=x",
      base + "//other",
    ])
      expect(resolve(invalid)).toBeNull();
  });
  it("limits clean requests to the reviewed method, parameters, prefix and record segment", () => {
    const binding = resolve();
    if (!binding) throw Error("binding missing");
    const match = (path: string, method = "GET", headers = new Headers()) =>
      remoteOperation(binding, new URL(base + path), { method, headers });
    expect(match("/sources")).toBe("discover");
    expect(match("/status")).toBe("health");
    expect(match("/records/ab%3A1?bbox=0,0,1,1&limit=2")).toBe("query");
    for (const path of [
      "/sources?lat=1",
      "/sources/",
      "/records/%2Fsecret",
      "/records/%252f",
      "/records/a/b",
      "/records/a?limit=-1",
      "/records/a?limit=1&limit=2",
      "/records/a?bbox=bad",
      "2/sources",
    ])
      expect(match(path)).toBeNull();
    expect(match("/sources", "POST")).toBeNull();
    expect(match("/sources", "GET", new Headers({ Authorization: "redacted" }))).toBeNull();
    expect(remoteBindingsSchema.safeParse([{ ...declaration, origin: "*" }]).success).toBe(false);
    expect(remoteBindingsSchema.safeParse([declaration, declaration]).success).toBe(false);
  });
});

import {
  acceptRemoteCatalogue,
  admitRemote,
  completeDiscovery,
  installProviderAccess,
} from "../provider-access";

it("requires a fresh approved discovery for publication, and a separate grant for queries", () => {
  const binding = resolve();
  if (!binding) throw Error("binding missing");
  const owner = {};
  const access = {
    revision: "start",
    ready: true,
    enabled: new Set(["reports"]),
    blocked: new Set<string>(),
    localOnly: false,
    denied: new Set<string>(),
    approved: new Set<string>(),
    bindings: new Map([[owner, binding]]),
  };
  const stop = installProviderAccess(() => access);
  const discover = new URL(base + "/sources");
  const allow = (path: string) => admitRemote(owner, new URL(base + path), { method: "GET" });
  try {
    expect(allow("/sources")).toBe(false);
    access.approved.add("remote.reports.discover");
    expect(allow("/sources")).toBe(true);
    expect(allow("/status")).toBe(false);
    completeDiscovery(owner, discover);
    access.revision = "changed";
    expect(acceptRemoteCatalogue(owner)).toBe(false);
    completeDiscovery(owner, discover);
    expect(acceptRemoteCatalogue(owner)).toBe(true);
    expect(allow("/records/a")).toBe(false);
    access.approved.add("remote.reports.query");
    expect(allow("/records/a")).toBe(true);
    expect(admitRemote(owner, new URL(base + "/records/a"), { method: "GET", scoped: true })).toBe(
      false,
    );
    access.approved.delete("remote.reports.discover");
    expect(allow("/records/a")).toBe(false);
    access.localOnly = true;
    expect(allow("/sources")).toBe(false);
  } finally {
    stop();
  }
});

describe("host-authenticated remote operations", () => {
  const spec = {
    ...declaration,
    schemaVersion: 2,
    auth: "proxy-bearer",
    network: "private",
    privateAddresses: ["10.1.2.3"],
  };
  const privateBase = "https://conditions.internal:8443/v1";
  it("binds a private endpoint to the reviewed addresses, owner and credential generation", async () => {
    const { activateBinding } = await import("../remote-service-binding");
    const definition = resolveRemoteBinding(installed, spec, { base: privateBase });
    expect(definition?.base).toBe(privateBase);
    if (!definition) throw Error("missing definition");
    expect(resolveRemoteBinding(installed, spec, { base: "https://10.1.2.3:8443" })).toBeTruthy();
    expect(
      resolveRemoteBinding(
        installed,
        { ...spec, privateAddresses: ["fd10::1"] },
        { base: privateBase },
      )?.identity,
    ).not.toEqual(definition.identity);
    const first = activateBinding(definition, "one");
    expect(first.identity).not.toEqual(activateBinding(definition, "two").identity);
    expect(first.bindingKey).toBe(definition.identity);
    expect(
      remoteOperation(first, new URL(privateBase + "/sources"), {
        method: "GET",
        headers: new Headers({ authorization: "Bearer bogus" }),
      }),
    ).toBeNull();
    expect(
      resolveRemoteBinding(
        installed,
        { ...spec, network: "public", privateAddresses: [] },
        { base },
      ),
    ).toBeTruthy();
  });
  it("refuses ambiguous addresses, broad grants and unrelated installations", () => {
    for (const address of [
      "127.0.0.1",
      "169.254.169.254",
      "fd00:ec2::254",
      "::ffff:10.1.2.3",
      "::1",
      "10.1.2.0/24",
      "8.8.8.8",
      "fe80::1",
      "10.1.2.3%eth0",
    ]) {
      expect(
        remoteBindingsSchema.safeParse([{ ...spec, privateAddresses: [address] }]).success,
        address,
      ).toBe(false);
    }
    for (const change of [
      { privateAddresses: [] },
      { network: "public" },
      { privateAddresses: ["10.1.2.3", "10.1.2.3"] },
      { extensionId: null },
      { auth: "anonymous" },
      { token: "unsafe" },
      { sourceId: "other" },
    ]) {
      expect(remoteBindingsSchema.safeParse([{ ...spec, ...change }]).success).toBe(false);
    }
    for (const url of [
      "https://10.1.2.4",
      "http://10.1.2.3",
      "https://127.0.0.1",
      "https://0xa010203",
      "https://localhost",
      "https://10.1.2.3:0",
      "https://metadata.google.internal./",
      "https://user@10.1.2.3",
      "https://10.1.2.3/?x=y",
    ])
      expect(resolveRemoteBinding(installed, spec, { base: url })).toBeNull();
    expect(
      resolveRemoteBinding({ ...installed, staticSources: ["static"] }, spec, {
        base: privateBase,
      }),
    ).toBeNull();
  });
});
