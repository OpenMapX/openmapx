import "./test/integration-http";

import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HttpClient, WeatherProvider } from "@openmapx/integration-framework";
import { build } from "esbuild";
import { afterEach, expect, it, vi } from "vitest";
import { scaffoldExtension } from "../../../packages/extension-cli/src/commands/scaffold";
import { createIntegrationHostTestApp } from "./__tests__/support/integration-host-environment";
import {
  getIntegration,
  getIntegrationProviders,
  initIntegrations,
  reloadIntegrations,
  setInstalledIntegrationResolver,
  shutdownIntegrations,
} from "./integration-host";
import {
  bindProviderAccess,
  getGatedIntegrationIds,
  getGatedRequestIds,
  invalidateDataUsePolicy,
  providerSettingsPreview,
  refreshDataUsePolicy,
} from "./services/data-use-policy";
import { setRemoteOwnerResolver } from "./services/installed-remote";
import { hostedSourceAllowed } from "./services/provider-access";

const settings = vi.hoisted(() => ({ values: {} as Record<string, unknown> }));
vi.mock("./services/settings", () => ({
  settingDefinition: (key: string) => key,
  settingFromEnvironment: () => undefined,
  resolveSettingValues: async () => structuredClone(settings.values),
}));

const id = "demo-weather";
const grant = "remote.demo-weather.query";
const origin = "https://api.example.com";
const endpoint = `${origin}/v1/weather`;
const env = globalThis as typeof globalThis & { __weatherHttp?: HttpClient };
function weatherDeclaration() {
  const guide = readFileSync(
    join(import.meta.dirname, "../../../docs/docs/developer/building-an-external-extension.md"),
    "utf8",
  );
  const block = [...guide.matchAll(/^```json\n([\s\S]*?)\n```/gm)].find(
    (match) => match[1]?.includes('"demo-weather"') && match[1].includes('"operations"'),
  );
  if (!block?.[1]) throw Error("Missing documented weather declaration");
  return JSON.parse(block[1])[0];
}

async function installWeather(root: string, extensionId: string | null) {
  const directory = scaffoldExtension({ id, shape: "provider", domain: "weather", outDir: root });
  const backend = "dist/backend/index.mjs";
  await build({
    stdin: {
      resolveDir: directory,
      contents: `import { setup as start } from "./src/backend/index.ts";
        export function setup(ctx) { globalThis.__weatherHttp = ctx.http; start(ctx); }`,
    },
    format: "esm",
    platform: "node",
    bundle: true,
    packages: "external",
    outfile: join(directory, backend),
  });
  setInstalledIntegrationResolver(
    async () => [
      {
        integrationId: id,
        extensionId,
        files: ["manifest.json", "strings/en.json", backend].map((path) => ({
          path,
          sha256: createHash("sha256")
            .update(readFileSync(join(directory, path)))
            .digest("hex"),
        })),
      },
    ],
    async (parent, child) => parent === extensionId && child === id,
  );
  return join(directory, backend);
}

afterEach(() => {
  delete env.__weatherHttp;
  setInstalledIntegrationResolver(null);
  setRemoteOwnerResolver(undefined);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([null, "weather-pack"])(
  "authorizes only the verified scaffold's declared read (owner %s)",
  async (extensionId) => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-static-source-"));
    vi.stubEnv("OPENMAPX_INTEGRATION_CODE_CACHE_DIR", join(root, "cache"));
    const app = createIntegrationHostTestApp();
    const unbind = bindProviderAccess();
    const preview = () => providerSettingsPreview(settings.values);
    const refresh = async (changes: Record<string, unknown>) => {
      Object.assign(settings.values, changes);
      invalidateDataUsePolicy();
      await refreshDataUsePolicy();
    };
    const read = () => {
      const [provider] = getIntegrationProviders<WeatherProvider>(id, "weather");
      if (!provider) throw Error("Weather provider did not load");
      return provider.getCurrentWeather([13.405, 52.52]);
    };
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      requests.push(String(url));
      return Response.json({
        current: { temperatureC: 5, weatherCode: 0, time: "2026-01-01T12:00:00Z", isDay: true },
      });
    });
    const denied = { code: "HTTP_DESTINATION_REFUSED" };
    try {
      const backend = await installWeather(root, extensionId);
      let revision = "installed-1";
      setRemoteOwnerResolver((parent, child) =>
        parent === extensionId && child === id ? { version: "1.0.0", revision } : null,
      );
      settings.values = { "dataUse.localQueriesOnly": false };
      await initIntegrations(app, [{ directory: root, isBuiltIn: false }]);
      expect(getIntegration(id)).toMatchObject({
        enabled: true,
        isBuiltIn: false,
        loadState: "loaded",
      });
      await refresh({});
      const unboundCode = preview().choices[0]?.code;
      await refresh({ "dataUse.approvedSources": unboundCode });
      await expect(read()).rejects.toMatchObject(denied);
      const declaration = weatherDeclaration();
      const binding = extensionId ? { ...declaration, extensionId } : declaration;
      await refresh({ "dataUse.remoteBindings": [binding] });
      expect(preview().approved).toEqual([]);
      const [choice] = preview().choices;
      expect(choice).toMatchObject({ id: grant, effective: false, effectiveReason: "approval" });
      expect(choice?.name).toContain(origin);
      expect(choice?.name).toContain("/v1/weather");
      expect(choice?.name).toContain("lat");
      expect(choice?.name).toContain("lng");
      await expect(read()).rejects.toMatchObject(denied);
      expect(requests).toEqual([]);
      await refresh({ "dataUse.approvedSources": choice?.code });
      expect(preview().choices[0]).toMatchObject({ id: grant, effective: true });
      expect(preview().recipients).toEqual([grant]);
      expect(hostedSourceAllowed(id, true)).toBe(false);
      expect(await getGatedRequestIds()).not.toContain(id);
      expect(await getGatedIntegrationIds()).not.toContain(id);
      await expect(read()).resolves.toMatchObject({ source: id, current: { temperature: 5 } });
      const http = env.__weatherHttp;
      if (!http) throw Error("Missing host HTTP client");
      for (const url of [
        "https://other.example.com/v1/weather",
        `${origin}/v1/other`,
        `${origin}/other/../v1/weather`,
        `${endpoint}?token=secret`,
        `${endpoint}?lat=invalid`,
      ])
        await expect(http.get(url)).rejects.toMatchObject(denied);
      await expect(http.post(endpoint, {})).rejects.toMatchObject(denied);
      await expect(
        http.get(endpoint, { headers: { authorization: "secret" } }),
      ).rejects.toMatchObject(denied);
      await refresh({ "dataUse.localQueriesOnly": true });
      expect(preview().choices[0]?.effective).toBe(false);
      await expect(read()).rejects.toMatchObject(denied);
      await refresh({ "dataUse.localQueriesOnly": false });
      await expect(
        http.get(endpoint, {
          beforeDispatch: async () => refresh({ "dataUse.approvedSources": "" }),
        }),
      ).rejects.toMatchObject(denied);
      await expect(read()).rejects.toMatchObject(denied);
      await refresh({
        "dataUse.approvedSources": choice?.code,
        "dataUse.remoteBindings": [{ ...binding, origin: "https://another.example.com" }],
      });
      expect(preview().approved).toEqual([]);
      await expect(read()).rejects.toMatchObject(denied);
      await refresh({ "dataUse.remoteBindings": [binding] });
      expect(preview().approved).toEqual([grant]);
      if (extensionId) {
        revision = "installed-2";
        await refresh({});
        await expect(read()).rejects.toMatchObject(denied);
        revision = "installed-1";
      }
      appendFileSync(backend, "\n// new installed bundle\n");
      await reloadIntegrations();
      await refresh({});
      expect(preview().approved).toEqual([]);
      await expect(read()).rejects.toMatchObject(denied);
      unbind();
      await expect(read()).rejects.toMatchObject(denied);
      expect(requests).toEqual([`${endpoint}?lat=52.52&lng=13.405`]);
    } finally {
      await shutdownIntegrations();
      await app.close();
      unbind();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
