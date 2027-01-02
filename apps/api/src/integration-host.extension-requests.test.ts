import "./test/integration-http";

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { HttpClient, PhotoProvider, TidesProvider } from "@openmapx/integration-framework";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createIntegrationHostTestApp } from "./__tests__/support/integration-host-environment";
import {
  getIntegration,
  getIntegrationProviders,
  initIntegrations,
  setInstalledIntegrationResolver,
  shutdownIntegrations,
} from "./integration-host";
import { projectPhoto } from "./routes/image-hosts";
import {
  bindProviderAccess,
  getGatedIntegrationIds,
  invalidateDataUsePolicy,
  refreshDataUsePolicy,
} from "./services/data-use-policy";

const settings = vi.hoisted(() => ({ values: {} as Record<string, unknown> }));
vi.mock("./services/settings", () => ({
  settingDefinition: (key: string) => key,
  settingFromEnvironment: () => undefined,
  resolveSettingValues: async () => ({
    "dataUse.allowNonCommercial": true,
    "dataUse.allowGreyArea": true,
    "dataUse.localQueriesOnly": false,
    ...settings.values,
  }),
}));

// A community extension the host has never heard of.
const id = "harbour-guide";
const source = {
  sourceId: "harbour-api",
  name: "Harbour API",
  url: "https://www.harbours.example",
  providerCountry: "NL",
  providerPrivacyUrl: "https://www.harbours.example/privacy",
  commercialUse: "yes",
  endUserExposure: "server-only",
  licensing: licensingFromDeclaration("CC0-1.0"),
};
const manifest = {
  id,
  version: "1.0.0",
  platform: "1.0",
  quality: "community",
  domains: ["photos", "tides"],
  backend: { entry: "dist/backend/index.mjs" },
  configSchema: {
    type: "object",
    properties: { endpoint: { type: "string", title: "Own server", format: "url" } },
  },
  dataSources: [source],
};
const backend = `export function setup(ctx) {
  globalThis.__harbourHttp = ctx.http;
  const photo = {
    url: "https://cdn.pictures.example/harbour.jpg",
    source: "harbour-api",
    contributors: [{ sourceId: "harbour-api", name: "Harbour API" }],
  };
  ctx.registerPhotoProvider({ id: "harbours", name: "Harbours", search: async () => [photo] });
  ctx.registerTidesProvider({ id: "harbours", getTides: async () => null });
}`;

const globals = globalThis as typeof globalThis & { __harbourHttp?: HttpClient };
const refused = { code: "HTTP_DESTINATION_REFUSED" };
let stop: () => Promise<void>;
let requests: Request[];

async function start(env: Record<string, string> = {}): Promise<HttpClient> {
  const root = mkdtempSync(join(tmpdir(), "openmapx-extension-"));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, id, path)), { recursive: true });
    writeFileSync(join(root, id, path), text);
    return { path, sha256: createHash("sha256").update(text).digest("hex") };
  };
  const files = [
    write("manifest.json", JSON.stringify(manifest)),
    write("strings/en.json", JSON.stringify({ name: "Harbour guide" })),
    write("dist/backend/index.mjs", backend),
  ];
  vi.stubEnv("OPENMAPX_INTEGRATION_CODE_CACHE_DIR", join(root, "cache"));
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  setInstalledIntegrationResolver(async () => [{ integrationId: id, extensionId: null, files }]);
  const app = createIntegrationHostTestApp();
  const unbind = bindProviderAccess();
  await initIntegrations(app, [{ directory: root, isBuiltIn: false }]);
  await refreshDataUsePolicy();
  stop = async () => {
    await shutdownIntegrations();
    await app.close();
    unbind();
    rmSync(root, { recursive: true, force: true });
  };
  expect(getIntegration(id)).toMatchObject({ enabled: true, loadState: "loaded" });
  if (!globals.__harbourHttp) throw Error("Missing host HTTP client");
  return globals.__harbourHttp;
}

async function change(values: Record<string, unknown>) {
  settings.values = values;
  invalidateDataUsePolicy();
  await refreshDataUsePolicy();
}

beforeEach(() => {
  settings.values = {};
  requests = [];
  stop = async () => {};
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    requests.push(new Request(url, init));
    return Response.json({ ok: true });
  });
});
afterEach(async () => {
  await stop();
  delete globals.__harbourHttp;
  setInstalledIntegrationResolver(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("asks any provider an extension needs, without a change or a review in OpenMapX", async () => {
  const http = await start();
  await http.get("https://api.harbours.example/points/38.8977,-77.0365", {
    headers: { "X-Api-Key": "account" },
  });
  await http.get("https://api.harbours.example/search?q=M%C3%BCnster%20Hafen");
  await http.get("https://tiles.other.example/12/2105/1387.json");
  // Providers that built-in integrations use are open to everyone.
  await http.get("https://www.wikidata.org/w/api.php?action=query");
  await http.post("https://graph.harbours.example/graphql", { query: "{ harbours }" });
  expect(requests.map(({ method, url }) => `${method} ${new URL(url).hostname}`)).toEqual([
    "GET api.harbours.example",
    "GET api.harbours.example",
    "GET tiles.other.example",
    "GET www.wikidata.org",
    "POST graph.harbours.example",
  ]);
  expect(requests[0]?.headers.get("x-api-key")).toBe("account");
});

it("keeps photos and tides of an extension like those of a built-in integration", async () => {
  await start();
  expect((await getGatedIntegrationIds()).size).toBe(0);
  const [provider] = getIntegrationProviders<PhotoProvider>(id, "photos");
  const [photo] = (await provider?.search({ lat: 52, lng: 4 })) ?? [];
  if (!photo) throw Error("Missing photo");
  expect(projectPhoto(photo, id)?.url).toMatch(
    /^https:\/\/cdn\.pictures\.example\/harbour\.jpg#omx=harbour-guide\./,
  );
  expect(getIntegrationProviders<TidesProvider>(id, "tides")).toHaveLength(1);
});

it("refuses private addresses nobody entered, and redirects that lead to them", async () => {
  const http = await start();
  for (const url of ["http://127.0.0.1:3001/", "http://10.0.0.5/", "http://169.254.169.254/latest"])
    await expect(http.get(url)).rejects.toMatchObject(refused);
  expect(requests).toEqual([]);
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://10.0.0.5/" },
      }),
  );
  await expect(http.get("https://api.harbours.example/moved")).rejects.toThrow();
});

it("trusts the address an administrator entered and keeps its token to that server", async () => {
  const http = await start({
    INTEGRATION_HARBOUR_GUIDE_ENDPOINT: "http://192.168.1.20:8080/v1",
    INTEGRATION_HARBOUR_GUIDE_ENDPOINT_AUTHORIZATION: "Bearer proxy-token",
  });
  await http.get("http://192.168.1.20:8080/v1/harbours");
  await http.get("https://api.harbours.example/harbours");
  expect(requests.map((request) => request.headers.get("authorization"))).toEqual([
    "Bearer proxy-token",
    null,
  ]);
  await expect(http.get("http://192.168.1.21:8080/")).rejects.toMatchObject(refused);
  // A server in the local network belongs to the instance, others do not.
  await change({ "dataUse.localQueriesOnly": true });
  await expect(http.get("http://192.168.1.20:8080/v1/harbours")).resolves.toEqual({ ok: true });
  await expect(http.get("https://api.harbours.example/harbours")).rejects.toMatchObject(refused);
});

it("follows the administrator's licence setting", async () => {
  const http = await start();
  const original = source.commercialUse;
  const declared = getIntegration(id)?.manifest.dataSources?.[0];
  if (!declared) throw Error("Missing source");
  declared.commercialUse = "no";
  try {
    await change({ "dataUse.allowNonCommercial": false });
    expect(await getGatedIntegrationIds()).toEqual(new Set([id]));
    await expect(http.get("https://api.harbours.example/")).rejects.toMatchObject(refused);
    await change({});
    await expect(http.get("https://api.harbours.example/")).resolves.toEqual({ ok: true });
  } finally {
    declared.commercialUse = original as "yes";
  }
});
