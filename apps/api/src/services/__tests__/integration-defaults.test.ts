import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ONLINE_INTEGRATIONS_ENV,
  onlineIntegrationEntries,
  RECOMMENDED_ONLINE_SERVICES,
} from "@openmapx/core/services/online-integrations";
import { isPlatformEndpointId } from "@openmapx/core/utils/platform-endpoints";
import { asksProvider, type IntegrationManifest } from "@openmapx/integration-framework";
import { afterEach, expect, it, vi } from "vitest";
import { resolveConfigWithSources } from "../../integration-config";

vi.mock("../../db", () => ({ db: {} }));

const root = join(import.meta.dirname, "../../../../../integrations");
const manifests = readdirSync(root)
  .map((directory) => join(root, directory, "manifest.json"))
  .filter((file) => !file.includes("/_") && existsSync(file))
  .map((file) => JSON.parse(readFileSync(file, "utf8")) as IntegrationManifest);

type Fields = Record<string, { type?: string; default?: unknown } | undefined>;
const fields = ({ configSchema }: IntegrationManifest) =>
  (configSchema?.properties ?? {}) as Fields;

afterEach(() => vi.unstubAllEnvs());

it("leaves every built-in off that would contact someone without a key, address or option", () => {
  // Switching an integration on is the consent for its requests, so one that
  // needs no further input must not start switched on. Name what it needs in
  // the source's `requiredConfigKeys`, or set `enabled` to `false` by default.
  const asksUnprompted = manifests.filter((manifest) =>
    (manifest.dataSources ?? []).some(
      (source) =>
        asksProvider(source) &&
        !isPlatformEndpointId(source.sourceId) &&
        !source.requiredConfigKeys?.some((key) => !fields(manifest)[key]?.default),
    ),
  );
  expect(asksUnprompted.length).toBeGreaterThan(30);
  expect(
    asksUnprompted
      .filter((manifest) => fields(manifest).enabled?.default !== false)
      .map(({ id }) => id),
  ).toEqual([]);
});

it("recommends only services that work at once and do not forbid commercial use", () => {
  const entries = RECOMMENDED_ONLINE_SERVICES.flatMap((service) => service.entries);
  expect(new Set(entries).size).toBe(entries.length);
  for (const entry of entries) {
    const [id, option = "enabled"] = entry.split(".");
    const manifest = manifests.find((candidate) => candidate.id === id);
    expect(manifest && fields(manifest)[option], entry).toMatchObject({
      type: "boolean",
      default: false,
    });
    const asked = (manifest?.dataSources ?? []).filter((source) =>
      option === "enabled"
        ? asksProvider(source) && !source.requiredConfigKeys
        : source.requiredConfigKeys?.includes(option),
    );
    expect(asked.length, entry).toBeGreaterThan(0);
    for (const source of asked)
      expect(["yes", "conditional"], entry).toContain(source.commercialUse);
  }
});

it("switches on what the setup chose, and lets a saved switch win", async () => {
  const resolve = (id: string, stored?: Record<string, unknown>) =>
    resolveConfigWithSources(
      manifests.find((manifest) => manifest.id === id) as IntegrationManifest,
      join(root, id),
      {
        integrationConfigs: new Map(stored ? [[id, stored]] : []),
        extensionSettingsByComponent: new Map(),
        vaultSecretRowsByIntegration: new Map(),
      },
    );
  expect((await resolve("weather-bright-sky")).enabled?.value).toBe(false);
  vi.stubEnv(ONLINE_INTEGRATIONS_ENV, "weather-bright-sky, photos.osmImages");
  expect(onlineIntegrationEntries(process.env).size).toBe(2);
  expect((await resolve("weather-bright-sky")).enabled).toEqual({ value: true, source: "default" });
  expect((await resolve("photos")).osmImages?.value).toBe(true);
  expect((await resolve("weather-met-norway")).enabled?.value).toBe(false);
  expect((await resolve("weather-bright-sky", { enabled: false })).enabled).toEqual({
    value: false,
    source: "database",
  });
});
