import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parse } from "yaml";
import { overlayHostValues } from "./extension-overlay";

const administration = services.CONDITIONS_ADMINISTRATION;
const { serviceId, heavyServiceId, settings, extensionId } = administration;
let infra: string;

beforeEach(() => {
  infra = mkdtempSync(join(tmpdir(), "extension-overlay-"));
  mkdirSync(join(infra, "secrets"), { mode: 0o700 });
});
afterEach(() => rmSync(infra, { recursive: true, force: true }));

const configSchema = {
  type: "object",
  required: [settings.instanceId],
  properties: {
    [settings.instanceId]: { type: "string" },
    [settings.port]: { type: "string", default: "" },
    [settings.host]: { type: "string", default: "" },
    [settings.token]: { type: "string", "x-openmapx-secret": true },
  },
};
/** Both roles declare the listener's settings, as the publisher's manifests do. */
function installed(id: string, dependsOn: unknown[] = []): services.LoadedService {
  return {
    manifest: {
      id,
      name: id,
      version: "1.0.0",
      platform: "1.0",
      quality: "community",
      container: {
        image: "ghcr.io/example/ingest",
        tag: "1.0.0",
        digest: `sha256:${"a".repeat(64)}`,
        memory: "256m",
        expose: [4100],
        dependsOn,
      },
      requests: { reachableByPlatform: true },
      configSchema,
    } as unknown as services.ServiceManifest,
    directory: infra,
    isBuiltIn: false,
    enabled: true,
    extension: { id: extensionId, approvedGrants: ["reachable-by-platform"] },
  };
}
const input = (): services.ConfigurationInput => ({
  domain: "example.test",
  selectedRoots: [serviceId],
  serviceConfigs: [{ serviceId, values: { [settings.instanceId]: "maps.example.org" } }],
  serviceSecrets: [],
});
const tokenPath = () => join(infra, "secrets", administration.secretFile);

it("opens the listener of the installed service alone, with a token that stays a secret", () => {
  const loaded = [
    installed(serviceId),
    installed(heavyServiceId, [{ service: serviceId, condition: "service_healthy" }]),
  ];
  const configuration = input();
  configuration.selectedRoots.push(heavyServiceId);
  configuration.serviceConfigs.push({
    serviceId: heavyServiceId,
    values: { [settings.instanceId]: "maps.example.org" },
  });
  overlayHostValues(infra, configuration, loaded, undefined, {});
  const token = readFileSync(tokenPath(), "utf8");
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(statSync(tokenPath()).mode & 0o777).toBe(0o444);

  const { rendered } = services.renderConfiguration({
    infraDir: infra,
    services: loaded,
    input: configuration,
    env: {},
    release: null,
  });
  expect(rendered.composeYaml).not.toContain(token);
  const compose = parse(rendered.composeYaml).services;
  expect(compose[serviceId].environment).toMatchObject({
    [settings.port]: "4101",
    [settings.host]: "0.0.0.0",
    [`${settings.token}_FILE`]: `/run/secrets/${settings.token}`,
  });
  // Never published on the host, and the second process has no listener.
  expect(compose[serviceId].ports).toBeUndefined();
  expect(compose[heavyServiceId].environment[settings.port]).toBe("");
  expect(JSON.stringify(compose[heavyServiceId])).not.toContain(`${settings.token}_FILE`);
  // The worker starts once the primary has migrated and answers.
  expect(compose[heavyServiceId].depends_on).toEqual({
    [serviceId]: { condition: "service_healthy" },
  });
});

it("keeps the token across renders and replaces what was saved for its settings", () => {
  const first = input();
  overlayHostValues(infra, first, [installed(serviceId)], undefined, {});
  const second = input();
  second.serviceConfigs = second.serviceConfigs.map((row) => ({
    ...row,
    values: { ...row.values, [settings.port]: "1" },
  }));
  second.serviceSecrets.push({ serviceId, values: { [settings.token]: "chosen elsewhere" } });
  overlayHostValues(infra, second, [installed(serviceId)], undefined, {});
  expect(second).toEqual(first);
});

it("switches the listener off where the service cannot be administered", () => {
  const configuration = input();
  overlayHostValues(infra, configuration, [installed(serviceId)], undefined, {});
  // The API still has its file to mount, and nothing accepts it.
  for (const loaded of [[], [{ ...installed(serviceId), enabled: false }]]) {
    const saved = structuredClone(configuration);
    overlayHostValues(infra, saved, loaded, undefined, {});
    expect(saved.serviceConfigs).toEqual(input().serviceConfigs);
    expect(saved.serviceSecrets).toEqual([{ serviceId, values: {} }]);
  }
  expect(readFileSync(tokenPath(), "utf8")).toHaveLength(43);
});

it("refuses a host variable for a setting the host decides", () => {
  const name = services.serviceConfigEnvName(serviceId, settings.token);
  expect(() =>
    overlayHostValues(infra, input(), [installed(serviceId)], undefined, { [name]: "x" }),
  ).toThrow(`Remove ${name} from the host environment`);
});
