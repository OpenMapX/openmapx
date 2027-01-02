import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services as coreServices } from "@openmapx/core/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const { CONDITIONS_ADMINISTRATION, CONDITIONS_ADMINISTRATION_URL, CONDITIONS_READER_URL } =
  coreServices;
const { extensionId, serviceId, heavyServiceId, settings } = CONDITIONS_ADMINISTRATION;
const state = vi.hoisted(() => ({
  extension: [] as unknown[],
  rows: [] as unknown[],
  services: [] as unknown[],
}));
vi.mock("../../db", () => ({
  db: { select: () => ({ from: () => ({ where: async () => state.extension }) }) },
}));
vi.mock("../extension-setting-rows", () => ({
  readCurrentExtensionSettingRows: async () => state.rows,
}));
vi.mock("../service-registry", () => ({
  getServiceRegistry: () => ({ list: () => state.services }),
}));

const directory = mkdtempSync(join(tmpdir(), "conditions-target-"));
const tokenFile = join(directory, "token");
const TOKEN = "t".repeat(43);
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

const service = (id: string, over: Record<string, unknown> = {}) => ({
  manifest: {
    id,
    container: {},
    configSchema: {
      properties: {
        [settings.port]: {},
        [settings.host]: {},
        [settings.token]: { "x-openmapx-secret": true },
      },
    },
  },
  isBuiltIn: false,
  enabled: true,
  extension: { id: extensionId, approvedGrants: ["reachable-by-platform"] },
  ...over,
});
const setting = (key: string, value: string, component: string, target = key) => ({
  extensionId,
  key,
  value,
  ciphertext: null,
  targets: [{ component, key: target }],
});
const remote = (value: string) => setting("remoteEndpoint", value, `integration:${extensionId}`);

beforeEach(() => {
  vi.stubEnv("CONDITIONS_ADMINISTRATION_TOKEN_FILE", tokenFile);
  writeFileSync(tokenFile, TOKEN);
  state.extension = [{ enabled: true, version: "0.13.0" }];
  state.rows = [
    setting("instanceId", "maps.example.org", `service:${serviceId}`, settings.instanceId),
  ];
  state.services = [service(serviceId), service(heavyServiceId)];
});
async function read() {
  const { readConditionsAdministration } = await import("./target");
  return readConditionsAdministration();
}

describe("the administered conditions service", () => {
  it("is called at its fixed address with the host's token and its own instance id", async () => {
    const { view, target } = await read();
    expect(target).toEqual({
      baseUrl: CONDITIONS_ADMINISTRATION_URL,
      readerUrl: CONDITIONS_READER_URL,
      token: TOKEN,
      instanceId: "maps.example.org",
    });
    expect(view).toEqual({
      state: "ready",
      version: "0.13.0",
      instanceId: "maps.example.org",
      serviceId,
      heavy: { serviceId: heavyServiceId, state: "enabled" },
    });
    // What the browser is told of the installation holds no secret.
    expect(JSON.stringify(view)).not.toContain(TOKEN);
  });

  it("keeps the local target when the map reads another server", async () => {
    state.rows.push(remote("https://user:pass@conditions.example.org/api?key=1"));
    const { view, target } = await read();
    expect(target?.baseUrl).toBe(CONDITIONS_ADMINISTRATION_URL);
    expect(view).toMatchObject({
      state: "ready",
      remoteEndpoint: "https://conditions.example.org/api",
    });
  });

  it.each([
    ["not_installed", () => (state.extension = [])],
    ["disabled", () => (state.extension = [{ enabled: false, version: "0.13.0" }])],
    ["service_off", () => (state.services = [])],
    ["service_off", () => (state.services = [service(serviceId, { enabled: false })])],
    [
      "remote",
      () => {
        state.services = [];
        state.rows = [remote("https://conditions.example.org")];
      },
    ],
    [
      "unsupported",
      () => (state.services = [service(serviceId, { manifest: { id: serviceId, container: {} } })]),
    ],
    [
      "not_reachable",
      () =>
        (state.services = [
          service(serviceId, { extension: { id: extensionId, approvedGrants: [] } }),
        ]),
    ],
    ["not_provisioned", () => rmSync(tokenFile)],
    ["not_provisioned", () => (state.rows = [])],
  ])("has no target while it is %s", async (expected, arrange) => {
    arrange();
    const { view, target } = await read();
    expect(view.state).toBe(expected);
    expect(target).toBeNull();
  });

  it.each([
    ["off", [service(serviceId), service(heavyServiceId, { enabled: false })]],
    ["not_installed", [service(serviceId)]],
  ])("administers the primary alone when the second process is %s", async (heavy, services) => {
    state.services = services;
    const { view, target } = await read();
    expect(target).not.toBeNull();
    expect(view.heavy).toEqual({ serviceId: heavyServiceId, state: heavy });
  });
});
