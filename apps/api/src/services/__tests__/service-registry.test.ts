import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { services } from "@openmapx/core/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getServiceRegistry,
  initServiceRegistry,
  resolveRequiresForIntegration,
} from "../service-registry";

let tmp: string;
let originalCwd: string;

function writeManifest(slug: string, body: Record<string, unknown>) {
  const dir = join(tmp, "services", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "service.json"), JSON.stringify(body), "utf-8");
}

/** The operator's persisted selection, as `services enable` leaves it. */
function writeSelection(selection: unknown) {
  const path = services.serviceSelectionPath(join(tmp, "infra", "docker"));
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(selection, null, 2), { encoding: "utf-8", mode: 0o600 });
}

const baseManifest = {
  name: "Test",
  version: "1.0.0",
  quality: "built-in",
  container: { image: "t/x", tag: "latest", expose: [80] },
};

beforeEach(() => {
  delete process.env.OPENMAPX_ENABLED_SERVICES;
  delete process.env.OPENMAPX_APPLIED_SERVICES;
  originalCwd = process.cwd();
  tmp = mkdtempSync(join(tmpdir(), "openmapx-api-service-registry-"));
  mkdirSync(join(tmp, "apps", "api"), { recursive: true });
  mkdirSync(join(tmp, "infra", "docker"), { recursive: true });
  writeFileSync(join(tmp, "pnpm-workspace.yaml"), "packages: []\n");
  process.chdir(join(tmp, "apps", "api"));
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(tmp, { recursive: true, force: true });
});

describe("initServiceRegistry", () => {
  it("honors the persisted service-selection file when env selection is absent", async () => {
    writeManifest("api", {
      ...baseManifest,
      id: "api",
      container: {
        ...baseManifest.container,
        dependsOn: [{ service: "postgis", condition: "service_healthy" }],
      },
    });
    writeManifest("postgis", { ...baseManifest, id: "postgis" });
    writeManifest("valhalla", { ...baseManifest, id: "valhalla" });
    writeManifest("traefik", { ...baseManifest, id: "traefik" });
    writeManifest("well-known", { ...baseManifest, id: "well-known" });
    writeManifest("web", { ...baseManifest, id: "web" });
    writeManifest("redis", { ...baseManifest, id: "redis" });
    writeManifest("data-manager", { ...baseManifest, id: "data-manager" });

    writeSelection({ selected: ["api", "valhalla"] });

    await initServiceRegistry();

    const enabled = getServiceRegistry()
      .enabled()
      .map((service) => service.manifest.id)
      .sort();
    expect(enabled).toEqual(["api", "postgis", "valhalla"]);
  });

  it("prefers OPENMAPX_ENABLED_SERVICES over the persisted selection file", async () => {
    writeManifest("api", { ...baseManifest, id: "api" });
    writeManifest("postgis", { ...baseManifest, id: "postgis" });
    writeManifest("valhalla", { ...baseManifest, id: "valhalla" });

    writeSelection({ selected: ["valhalla"] });
    process.env.OPENMAPX_ENABLED_SERVICES = "api,postgis";

    await initServiceRegistry();

    const enabled = getServiceRegistry()
      .enabled()
      .map((service) => service.manifest.id)
      .sort();
    expect(enabled).toEqual(["api", "postgis"]);
  });

  it("follows the applied generation rather than the selection it has not applied yet", async () => {
    writeManifest("api", { ...baseManifest, id: "api" });
    writeManifest("valhalla", { ...baseManifest, id: "valhalla" });
    const loaded = new services.ServiceRegistry({ rootDir: tmp });
    await loaded.load();
    await services.commitConfigurationGeneration({
      infraDir: join(tmp, "infra", "docker"),
      services: loaded.list(),
      input: {
        domain: "localhost",
        selectedRoots: ["valhalla"],
        serviceConfigs: [],
        integrationConfigs: [],
        serviceSecrets: [],
      },
    });
    writeSelection({ selected: ["api"] });

    await initServiceRegistry();

    expect(
      getServiceRegistry()
        .enabled()
        .map((service) => service.manifest.id),
    ).toEqual(["valhalla"]);
  });

  it("loads when the applied generation names a service that is no longer installed", async () => {
    // A failed extension install: its generation selected the service, then
    // the rollback removed the service's repository before restoring the
    // selection, which needs this registry. An API in its container reads the
    // baked list and never meets this; one run on the host reads the generation.
    writeManifest("api", { ...baseManifest, id: "api" });
    writeManifest("valhalla", { ...baseManifest, id: "valhalla" });
    const loaded = new services.ServiceRegistry({ rootDir: tmp });
    await loaded.load();
    await services.commitConfigurationGeneration({
      infraDir: join(tmp, "infra", "docker"),
      services: loaded.list(),
      input: {
        domain: "localhost",
        selectedRoots: ["api", "valhalla"],
        serviceConfigs: [],
        integrationConfigs: [],
        serviceSecrets: [],
      },
    });
    rmSync(join(tmp, "services", "valhalla"), { recursive: true });

    await initServiceRegistry();

    expect(
      getServiceRegistry()
        .enabled()
        .map((service) => service.manifest.id),
    ).toEqual(["api"]);
    const { getServiceRegistryWarnings } = await import("../service-registry");
    expect(getServiceRegistryWarnings()).toContain(
      "Applied service(s) are not installed: valhalla",
    );
  });

  it("takes the applied services its render baked into the API container", async () => {
    writeManifest("api", { ...baseManifest, id: "api" });
    writeManifest("postgis", { ...baseManifest, id: "postgis" });
    writeManifest("valhalla", { ...baseManifest, id: "valhalla" });
    process.env.OPENMAPX_APPLIED_SERVICES = "api,postgis";

    await initServiceRegistry();

    expect(
      getServiceRegistry()
        .enabled()
        .map((service) => service.manifest.id)
        .sort(),
    ).toEqual(["api", "postgis"]);
  });

  it("fails closed on a malformed or dangling trusted selection pointer", async () => {
    writeManifest("api", { ...baseManifest, id: "api" });
    const infraDir = join(tmp, "infra", "docker");
    const current = join(infraDir, services.CURRENT_CONFIGURATION);
    mkdirSync(dirname(current), { recursive: true, mode: 0o700 });
    symlinkSync(
      join(
        relative(dirname(current), join(infraDir, services.CONFIGURATION_GENERATIONS)),
        `cfg1_${"z".repeat(43)}`,
      ),
      current,
    );
    await expect(initServiceRegistry()).rejects.toThrow();
  });
});

it("refuses to resolve a captured service against a replacement registry endpoint", async () => {
  writeManifest("api", { ...baseManifest, id: "api" });
  process.env.OPENMAPX_ENABLED_SERVICES = "api";
  await initServiceRegistry();
  const loadedServices = structuredClone(getServiceRegistry().list());
  const resolve = () =>
    resolveRequiresForIntegration({
      manifestId: "example",
      requires: [{ service: "api" }],
      loadedServices,
      bindings: new Map(),
    }).get("api");
  expect(resolve()?.url).toMatch(/:80$/);
  writeManifest("api", {
    ...baseManifest,
    id: "api",
    container: { ...baseManifest.container, expose: [8000] },
  });
  await initServiceRegistry();
  expect(resolve()).toBeUndefined();
});
