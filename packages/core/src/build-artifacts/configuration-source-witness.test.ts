import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  configurationSourcesInspectionSchema,
  MAX_CONFIGURATION_FIELDS_PER_SERVICE,
} from "../ops/configuration-preparation-records";
import { serviceConfigEnvName } from "../services/config-env-names";
import { commitConfigurationGeneration } from "../services/configuration-generation";
import { writeServiceSelectionFile } from "../services/deployment";
import type { LoadedService } from "../services/types";
import {
  configurationHostFields,
  observeConfigurationSources,
  verifyConfigurationSourceWitness,
} from "./configuration-source-witness";
import {
  closeControlInstallation,
  openControlInstallation,
  provisionControlDirectories,
} from "./private-records";

let root: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "omx-source-witness-"));
  mkdirSync(join(root, "data"), { mode: 0o755 });
  await provisionControlDirectories(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
it("keeps host values private while detecting a changed persisted full selection", () => {
  const installation = openControlInstallation({
    infraDir: root,
    role: "ops-agent",
    serviceIds: ["motis"],
  });
  try {
    writeServiceSelectionFile(root, ["motis"]);
    const options = {
      installation,
      infraDir: root,
      services: [] as LoadedService[],
      authorityRevision: "v1",
      env: {},
    };
    const observed = observeConfigurationSources(options);
    verifyConfigurationSourceWitness({
      ...options,
      sourceRevision: observed.sourceRevision,
      expectedCurrentRevisionId: null,
    });
    writeServiceSelectionFile(root, []);
    expect(() =>
      verifyConfigurationSourceWitness({
        ...options,
        sourceRevision: observed.sourceRevision,
        expectedCurrentRevisionId: null,
      }),
    ).toThrow("Host sources changed");
  } finally {
    closeControlInstallation(installation);
  }
});
it("reports namespaced fields and the actual supported manifest memory token without values", () => {
  const installation = openControlInstallation({
    infraDir: root,
    role: "ops-agent",
    serviceIds: ["motis"],
  });
  try {
    writeFileSync(join(root, ".env"), "MOTIS_SLOT_MEMORY=8g\nSERVICE_MOTIS_WORKERS=77\n", {
      mode: 0o600,
    });
    const services: LoadedService[] = [
      {
        directory: join(root, "motis"),
        isBuiltIn: true,
        enabled: true,
        manifest: {
          id: "motis",
          name: "MOTIS",
          version: "1.0.0",
          quality: "built-in",
          configSchema: { properties: { WORKERS: { type: "integer" } } },
          container: { image: "fixture/motis", tag: "1", memory: "${MOTIS_SLOT_MEMORY:-4g}" },
        },
      },
    ];
    const observed = observeConfigurationSources({
      installation,
      infraDir: root,
      services,
      authorityRevision: "v1",
      env: {},
    });
    expect(observed.services[0]?.fields).toContainEqual({
      key: "WORKERS",
      source: "host",
      envVar: "SERVICE_MOTIS_WORKERS",
    });
    expect(observed.services[0]?.fields).toContainEqual({
      key: "OPENMAPX_MEMORY_MIB",
      source: "host",
      envVar: "MOTIS_SLOT_MEMORY",
    });
    expect(JSON.stringify(observed)).not.toContain("8g");
    // Match the serialized value, not coincidental bytes inside its random source UUID.
    expect(JSON.stringify(observed)).not.toContain('"77"');
    expect(JSON.stringify(observed)).not.toContain('"value"');
  } finally {
    closeControlInstallation(installation);
  }
});
it("includes declared flat-schema host fields in the same private source witness", () => {
  const installation = openControlInstallation({
    infraDir: root,
    role: "ops-agent",
    serviceIds: ["motis"],
  });
  try {
    writeFileSync(join(root, ".env"), "SERVICE_MOTIS_WORKERS=77\n", { mode: 0o600 });
    const services: LoadedService[] = [
      {
        directory: join(root, "motis"),
        isBuiltIn: true,
        enabled: true,
        manifest: {
          id: "motis",
          name: "MOTIS",
          version: "1.0.0",
          quality: "built-in",
          configSchema: { WORKERS: { type: "integer" } },
          container: { image: "fixture/motis", tag: "1" },
        },
      },
    ];
    const observed = observeConfigurationSources({
      installation,
      infraDir: root,
      services,
      authorityRevision: "v1",
      env: {},
    });
    expect(observed.services[0]?.fields).toContainEqual({
      key: "WORKERS",
      source: "host",
      envVar: "SERVICE_MOTIS_WORKERS",
    });
    // Match the serialized value, not coincidental bytes inside its random source UUID.
    expect(JSON.stringify(observed)).not.toContain('"77"');
    expect(JSON.stringify(observed)).not.toContain('"value"');
  } finally {
    closeControlInstallation(installation);
  }
});

it("projects only validated non-secret platform ownership under the original revision witness", async () => {
  const installation = openControlInstallation({
    infraDir: root,
    role: "ops-agent",
    serviceIds: [],
  });
  try {
    const platform = {
      version: 1 as const,
      domain: { source: "database" as const, value: "adopted.example.test" },
    };
    const applied = await commitConfigurationGeneration({
      infraDir: root,
      services: [],
      input: {
        domain: "adopted.example.test",
        platform,
        selectedRoots: [],
        serviceConfigs: [],
        serviceSecrets: [],
        integrationConfigs: [],
      },
    });
    const options = {
      installation,
      infraDir: root,
      services: [] as LoadedService[],
      authorityRevision: "v1",
      env: { BETTER_AUTH_SECRET: "not-public" },
    };
    const observed = observeConfigurationSources(options);
    expect(observed.platform).toEqual(platform);
    expect(JSON.stringify(observed)).not.toContain("not-public");
    verifyConfigurationSourceWitness({
      ...options,
      sourceRevision: observed.sourceRevision,
      expectedCurrentRevisionId: applied.revisionId,
    });
  } finally {
    closeControlInstallation(installation);
  }
});

describe("services with many settings", () => {
  const builtIns = (): LoadedService[] => {
    const directory = fileURLToPath(new URL("../../../../services/", import.meta.url));
    return readdirSync(directory)
      .filter((entry) => existsSync(join(directory, entry, "service.json")))
      .map((entry) => ({
        manifest: JSON.parse(readFileSync(join(directory, entry, "service.json"), "utf8")),
        directory: join(directory, entry),
        isBuiltIn: true,
        enabled: true,
      }));
  };
  // Shaped like OpenConditions' ingest service, whose settings are named this long.
  const manySettings = (settings: number): LoadedService => ({
    manifest: {
      id: "openconditions-ingest",
      name: "Ingest",
      version: "1.0.0",
      platform: "1.0",
      quality: "community",
      configSchema: {
        type: "object",
        properties: Object.fromEntries(
          Array.from({ length: settings }, (_, index) => [
            `OPENCONDITIONS_FEED_SETTING_${String(index).padStart(3, "0")}`,
            { type: "string", description: "A feed setting the operator may change." },
          ]),
        ),
      },
      container: { image: "ghcr.io/example/ingest", tag: "1", memory: "256m" },
    },
    directory: "/synthetic",
    isBuiltIn: false,
    enabled: true,
    extension: { id: "openconditions", approvedGrants: [] },
  });
  // Every field set on the host: the largest witness these services produce.
  const hostEverything = (services: readonly LoadedService[]) =>
    Object.fromEntries(
      configurationHostFields(services, {}).flatMap((service) =>
        service.fields.map((field) => [serviceConfigEnvName(service.serviceId, field.key), "1"]),
      ),
    );
  const observe = (services: LoadedService[]) => {
    const installation = openControlInstallation({
      infraDir: root,
      role: "ops-agent",
      serviceIds: services.map((service) => service.manifest.id),
    });
    try {
      return observeConfigurationSources({
        installation,
        infraDir: root,
        services,
        authorityRevision: "v1",
        env: hostEverything(services),
      });
    } finally {
      closeControlInstallation(installation);
    }
  };

  it("observes a service with 512 fields beside every built-in", () => {
    const services = [...builtIns(), manySettings(510)];
    const observed = observe(services);
    const fields = observed.services.find(
      (service) => service.serviceId === "openconditions-ingest",
    )?.fields;
    expect(fields).toHaveLength(MAX_CONFIGURATION_FIELDS_PER_SERVICE);
    expect(fields?.every((field) => field.source === "host")).toBe(true);
    expect(configurationSourcesInspectionSchema.safeParse(observed).success).toBe(true);
  });

  it("refuses a service with 513 fields, naming it and the limit", () => {
    expect(() => observe([...builtIns(), manySettings(511)])).toThrow(
      'Service "openconditions-ingest" has 513 configuration fields; a service may have at most 512',
    );
    expect(
      configurationSourcesInspectionSchema.safeParse({
        revisionId: null,
        sourceRevision: "0f2c7b5e-5d0e-4f7b-9a59-5b6a8b0c2d11",
        services: [
          {
            serviceId: "openconditions-ingest",
            fields: Array.from({ length: 513 }, (_, index) => ({
              key: `K${index}`,
              source: "none",
            })),
          },
        ],
      }).success,
    ).toBe(false);
  });
});

it("does not assign foreign host ownership from community interpolation", () => {
  const service: LoadedService = {
    manifest: {
      id: "community-example",
      name: "Example",
      version: "1",
      quality: "community",
      configSchema: { type: "object", properties: { PUBLIC_VALUE: { type: "string" } } },
      container: {
        image: "example/community",
        tag: "1",
        environment: { PUBLIC_VALUE: "${DATABASE_URL}" },
      },
    },
    directory: "/synthetic",
    isBuiltIn: false,
    enabled: true,
  };
  const result = configurationHostFields([service], { DATABASE_URL: "synthetic-platform-secret" });
  expect(result[0]?.fields.find((field) => field.key === "PUBLIC_VALUE")).toEqual({
    key: "PUBLIC_VALUE",
    source: "none",
  });
  expect(JSON.stringify(result)).not.toContain("synthetic-platform-secret");
});
