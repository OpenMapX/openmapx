import type { OpsOperation } from "@openmapx/core/ops";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JobContext } from "../job-runner";

const fake = vi.hoisted(() => ({
  results: new Map<string, unknown>(),
  operations: [] as Array<{ operation: OpsOperation; keyNamespace: string; operationKey?: string }>,
  ps: [] as Array<{ service: string; state: string }>,
  order: [] as string[],
  installed: [] as Array<{ id: string }>,
  claims: new Map<string, Array<{ kind: string; name: string; source: string }>>(),
  repositories: [] as Array<{ repository: string; extensionId?: string }>,
  deletedTables: [] as string[],
  // Tables that hold a row of the extension, settings included.
  storedRows: [] as string[],
  failTransaction: false,
  gate: null as Promise<void> | null,
  afterCommit: vi.fn(async () => {}),
}));

vi.mock("../admin-job-ops", () => ({
  executeAdminJobOperation: vi.fn(
    async (
      _ctx: JobContext,
      operation: OpsOperation,
      keyNamespace: string,
      options: { operationKey?: string } = {},
    ) => {
      if (fake.gate) await fake.gate;
      fake.operations.push({ operation, keyNamespace, operationKey: options.operationKey });
      fake.order.push(operation.kind);
      if (!fake.results.has(operation.kind)) throw new Error(`No result for ${operation.kind}`);
      return fake.results.get(operation.kind);
    },
  ),
}));
vi.mock("../../utils/docker-compose", () => ({
  dockerComposePs: vi.fn(async () => fake.ps),
}));
vi.mock("../../db", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => fake.installed }) }) }),
  },
  sql: {
    begin: async (run: (client: unknown) => Promise<unknown>) => {
      fake.order.push("transaction");
      const result = await run({ client: true });
      if (fake.failTransaction) throw new Error("connection lost before COMMIT");
      fake.order.push("commit");
      return result;
    },
  },
}));
vi.mock("drizzle-orm/postgres-js", () => ({
  drizzle: () => ({
    delete: (table: Record<symbol, string>) => ({
      where: () => {
        const name = String(table[Symbol.for("drizzle:Name")] ?? "unknown");
        fake.deletedTables.push(name);
        return { returning: async () => (fake.storedRows.includes(name) ? [{ owner: "x" }] : []) };
      },
    }),
    select: () => ({
      from: (table: Record<symbol, string>) => ({
        where: () => ({
          limit: async () =>
            fake.storedRows.includes(String(table[Symbol.for("drizzle:Name")]))
              ? [{ key: "k" }]
              : [],
        }),
      }),
    }),
  }),
}));
vi.mock("../../extension-migrations", () => ({
  removeIntegrationData: vi.fn(async (_client: unknown, integrationId: string) => {
    fake.order.push(`integration data ${integrationId}`);
    return { schema: `ext_${integrationId}`, droppedErasures: 0, afterCommit: fake.afterCommit };
  }),
}));
vi.mock("../extension-name-claims", () => ({
  claimsOf: vi.fn(async (extensionId: string) => fake.claims.get(extensionId) ?? []),
  releaseNameClaims: vi.fn(async () => {
    fake.order.push("release claims");
  }),
}));
vi.mock("../extension-settings", () => ({
  deleteExtensionSettings: vi.fn(async () => {
    fake.order.push("delete settings");
  }),
}));
vi.mock("../community-service-inventory", () => ({
  readCommunityServices: vi.fn(async () => ({
    revisionId: "authority1_x",
    repositories: fake.repositories.map((entry) => ({
      repository: entry.repository,
      url: null,
      commit: null,
      extensionId: entry.extensionId ?? null,
      pending: null,
    })),
    // What an agent that does not report a service's extension sends; the
    // repository's record still names it.
    services: fake.repositories.map((entry) => ({
      repository: entry.repository,
      extensionId: null,
      manifest: {},
      directory: "",
      approvedGrants: [],
    })),
    incompatible: [],
    problems: [],
  })),
}));

const {
  ExtensionDatabaseRefusedError,
  provisionExtensionDatabase,
  removeExtensionData,
  removeExtensionDatabase,
  removeExtensionNetworks,
  removeExtensionVolumes,
} = await import("../extension-data-removal");
const { removeIntegrationData } = await import("../../extension-migrations");
const { createDurableOpsKey } = await import("../ops-client");
const { ExtensionPreflightError } = await import("../extension-errors");
const installer = await import("../extension-installer");
const { withExtensionChangeLock } = await import("../extension-recovery");

const options = { ctx: { jobId: "job-1" } as unknown as JobContext, operationKey: "opk1_step" };

const agent = {
  result(kind: string, value: unknown) {
    fake.results.set(kind, value);
  },
  calls(kind: string) {
    return fake.operations.filter((entry) => entry.operation.kind === kind);
  },
};

function stackStatus(services: Array<{ serviceId: string; state: string }>): void {
  fake.ps = services.map((service) => ({
    service: service.serviceId,
    state: service.state === "stopped" ? "not-running" : service.state,
  }));
}

beforeEach(() => {
  fake.results.clear();
  fake.operations.length = 0;
  fake.order.length = 0;
  fake.installed = [];
  fake.claims.clear();
  fake.repositories = [];
  fake.deletedTables.length = 0;
  fake.storedRows = ["service_secret", "extension_setting"];
  fake.failTransaction = false;
  fake.gate = null;
  fake.afterCommit.mockReset();
  fake.afterCommit.mockImplementation(async () => {
    fake.order.push("after commit");
  });
  vi.mocked(removeIntegrationData).mockClear();
  stackStatus([{ serviceId: "postgis", state: "running" }]);
});

function claims(extensionId: string, list: Array<{ kind: string; name: string; source: string }>) {
  fake.claims.set(extensionId, list);
}
function order() {
  return fake.order.filter((step) =>
    [
      "extensionVolumes.remove",
      "extensionDatabase.remove",
      "extensionNetworks.remove",
      "transaction",
    ].includes(step),
  );
}
const lastCall = (kind: string) => agent.calls(kind).at(-1)?.operation;
async function installedExtensionRow(id: string) {
  fake.installed = [{ id }];
}
function removalResults() {
  agent.result("extensionVolumes.remove", {
    removed: ["openmapx_openmapx-demo-data"],
    inUse: [],
    platformOwned: [],
  });
  agent.result("extensionDatabase.remove", {
    removedRoles: ["demo_writer"],
    removedSchemas: ["demo"],
    refused: [],
  });
  agent.result("extensionNetworks.remove", { removed: ["openmapx-peers-demo-ext"], inUse: [] });
}

describe("removing an extension's data", () => {
  it("removes in order: networks, roles, volumes, then rows", async () => {
    removalResults();
    claims("demo-ext", [
      { kind: "database-role", name: "demo_writer", source: "verified" },
      { kind: "integration", name: "demo-int", source: "verified" },
      { kind: "service", name: "demo", source: "verified" },
    ]);
    const result = await removeExtensionData(options.ctx, "demo-ext");
    expect(order()).toEqual([
      "extensionNetworks.remove",
      "extensionDatabase.remove",
      "extensionVolumes.remove",
      "transaction",
    ]);
    expect(lastCall("extensionDatabase.remove")).toMatchObject({
      extensionId: "demo-ext",
      roles: ["demo_writer"],
    });
    expect(removeIntegrationData).toHaveBeenCalledWith(expect.anything(), "demo-int");
    expect(result.removed).toEqual(
      expect.arrayContaining([
        "volume openmapx_openmapx-demo-data",
        "database role demo_writer",
        "database schema demo",
        "network openmapx-peers-demo-ext",
        "integration data demo-int",
        "settings and stored configuration",
      ]),
    );
    expect(fake.deletedTables.sort()).toEqual([
      "capability_binding",
      "integration_config",
      "integration_secret",
      "service_config",
      "service_secret",
    ]);
    // Claims go last, inside the transaction, after the rows and settings.
    expect(fake.order.slice(fake.order.indexOf("transaction"))).toEqual([
      "transaction",
      "integration data demo-int",
      "delete settings",
      "release claims",
      "commit",
      "after commit",
    ]);
  });

  it("names settings and stored configuration only when there were some", async () => {
    agent.result("extensionVolumes.remove", { removed: [], inUse: [], platformOwned: [] });
    agent.result("extensionNetworks.remove", { removed: [], inUse: [] });
    fake.storedRows = [];
    await expect(removeExtensionData(options.ctx, "demo-ext")).resolves.toEqual({ removed: [] });
    fake.storedRows = ["extension_setting"];
    await expect(removeExtensionData(options.ctx, "demo-ext")).resolves.toEqual({
      removed: ["settings and stored configuration"],
    });
    fake.storedRows = ["capability_binding"];
    await expect(removeExtensionData(options.ctx, "demo-ext")).resolves.toEqual({
      removed: ["settings and stored configuration"],
    });
  });

  it("runs each agent operation under a key the job and extension determine", async () => {
    removalResults();
    claims("demo-ext", [{ kind: "database-role", name: "demo_writer", source: "verified" }]);
    await removeExtensionData(options.ctx, "demo-ext");
    expect(
      fake.operations.map(({ operation, operationKey }) => [operation.kind, operationKey]),
    ).toEqual([
      [
        "extensionNetworks.remove",
        createDurableOpsKey("extension.data.networks", "job-1:demo-ext"),
      ],
      [
        "extensionDatabase.remove",
        createDurableOpsKey("extension.data.database", "job-1:demo-ext"),
      ],
      ["extensionVolumes.remove", createDurableOpsKey("extension.data.volumes", "job-1:demo-ext")],
    ]);
  });

  it("refuses while a container of one of its services remains, before any agent step", async () => {
    removalResults();
    claims("demo-ext", [
      { kind: "database-role", name: "demo_writer", source: "verified" },
      { kind: "service", name: "demo", source: "verified" },
    ]);
    stackStatus([
      { serviceId: "postgis", state: "running" },
      { serviceId: "demo", state: "stopped" },
    ]);
    await expect(removeExtensionData(options.ctx, "demo-ext")).rejects.toThrow(
      'Service "demo" of extension "demo-ext" still has a container; remove the extension first',
    );
    expect(fake.operations).toHaveLength(0);
  });

  it("holds the extension change lock, so a change of the same extension waits for it", async () => {
    removalResults();
    claims("demo-ext", [{ kind: "database-role", name: "demo_writer", source: "verified" }]);
    let release: () => void = () => {};
    fake.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const removal = removeExtensionData(options.ctx, "demo-ext");
    const events: string[] = [];
    const install = withExtensionChangeLock(async () => {
      events.push(`install after ${fake.order.includes("transaction") ? "removal" : "nothing"}`);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual([]);
    release();
    await removal;
    await install;
    expect(events).toEqual(["install after removal"]);
  });

  it("runs inside a caller's extension change lock without waiting for itself", async () => {
    removalResults();
    await expect(
      withExtensionChangeLock(() => removeExtensionData(options.ctx, "demo-ext")),
    ).resolves.toMatchObject({ removed: expect.any(Array) });
  });

  it("calls no database operation for an extension without role claims", async () => {
    removalResults();
    claims("plain-ext", [{ kind: "service", name: "plain", source: "verified" }]);
    await removeExtensionData(options.ctx, "plain-ext");
    expect(agent.calls("extensionDatabase.remove")).toHaveLength(0);
  });

  it("stops before the rows when a volume is still in use", async () => {
    removalResults();
    agent.result("extensionVolumes.remove", { removed: [], inUse: ["v1"], platformOwned: [] });
    await expect(removeExtensionData(options.ctx, "demo-ext")).rejects.toThrow(
      "Volume v1 is still in use",
    );
    expect(order()).not.toContain("transaction");
  });

  it.each(["busy", "elsewhere"] as const)(
    "stops before any volume or row when a role is refused as %s, so a later run can finish",
    async (reason) => {
      removalResults();
      claims("demo-ext", [{ kind: "database-role", name: "demo_writer", source: "verified" }]);
      agent.result("extensionDatabase.remove", {
        removedRoles: [],
        removedSchemas: [],
        refused: [{ role: "demo_writer", reason }],
      });
      await expect(removeExtensionData(options.ctx, "demo-ext")).rejects.toThrow(
        'Database role "demo_writer"',
      );
      expect(order()).toEqual(["extensionNetworks.remove", "extensionDatabase.remove"]);
    },
  );

  it("stops before any volume or role when a network is still in use", async () => {
    removalResults();
    claims("demo-ext", [{ kind: "database-role", name: "demo_writer", source: "verified" }]);
    agent.result("extensionNetworks.remove", { removed: [], inUse: ["openmapx-peers-demo-ext"] });
    await expect(removeExtensionData(options.ctx, "demo-ext")).rejects.toThrow(
      "Network openmapx-peers-demo-ext is still in use",
    );
    expect(order()).toEqual(["extensionNetworks.remove"]);
  });

  it("refuses an installed extension", async () => {
    removalResults();
    await installedExtensionRow("demo-ext");
    await expect(removeExtensionData(options.ctx, "demo-ext")).rejects.toThrow(
      'Extension "demo-ext" is installed; its data is removed by uninstalling it',
    );
    expect(fake.operations).toHaveLength(0);
  });

  it("refuses while a service repository of the extension is still published", async () => {
    removalResults();
    fake.repositories = [
      { repository: "other-repo", extensionId: "other-ext" },
      { repository: "demo-repo", extensionId: "demo-ext" },
    ];
    await expect(removeExtensionData(options.ctx, "demo-ext")).rejects.toThrow(
      'Extension "demo-ext" still has a published service repository (demo-repo); remove the extension first',
    );
    expect(fake.operations).toHaveLength(0);
  });

  it("finishes integration data only after the commit, and not when the transaction fails", async () => {
    removalResults();
    claims("demo-ext", [{ kind: "integration", name: "demo-int", source: "verified" }]);
    fake.failTransaction = true;
    await expect(removeExtensionData(options.ctx, "demo-ext")).rejects.toThrow(
      "connection lost before COMMIT",
    );
    expect(removeIntegrationData).toHaveBeenCalledOnce();
    expect(fake.afterCommit).not.toHaveBeenCalled();
    // The rerun finds the same claims and completes.
    fake.failTransaction = false;
    await removeExtensionData(options.ctx, "demo-ext");
    expect(fake.afterCommit).toHaveBeenCalledOnce();
    expect(fake.order.at(-2)).toBe("commit");
    expect(fake.order.at(-1)).toBe("after commit");
  });
});

describe("extension data removal", () => {
  it("turns a refused role into a message the admin reads", async () => {
    agent.result("extensionDatabase.provision", {
      roles: [],
      refused: [{ role: "demo_writer", reason: "foreign-owner" }],
    });
    await expect(provisionExtensionDatabase("demo-ext", options)).rejects.toThrow(
      'Database role "demo_writer" belongs to another extension',
    );
    agent.result("extensionDatabase.provision", {
      roles: [],
      refused: [{ role: "demo_writer", reason: "invalid" }],
    });
    await expect(provisionExtensionDatabase("demo-ext", options)).rejects.toBeInstanceOf(
      ExtensionPreflightError,
    );
    await expect(provisionExtensionDatabase("demo-ext", options)).rejects.toThrow(
      'Database role "demo_writer" was refused',
    );
  });

  it("says so when the database service is not running, without calling the agent", async () => {
    stackStatus([{ serviceId: "postgis", state: "stopped" }]);
    await expect(provisionExtensionDatabase("demo-ext", options)).rejects.toThrow(
      "The database service is not running",
    );
    expect(agent.calls("extensionDatabase.provision")).toHaveLength(0);
  });

  it("returns the provisioned roles under the step's operation key", async () => {
    agent.result("extensionDatabase.provision", {
      roles: [{ name: "demo_writer", created: true, schemas: ["demo"] }],
      refused: [],
    });
    await expect(provisionExtensionDatabase("demo-ext", options)).resolves.toEqual([
      { name: "demo_writer", created: true, schemas: ["demo"] },
    ]);
    expect(agent.calls("extensionDatabase.provision")).toEqual([
      {
        operation: { kind: "extensionDatabase.provision", extensionId: "demo-ext" },
        keyNamespace: "extension.database.provision",
        operationKey: "opk1_step",
      },
    ]);
  });

  it("removes roles and reports refusals the same way", async () => {
    agent.result("extensionDatabase.remove", {
      removedRoles: ["demo_writer"],
      removedSchemas: ["demo"],
      refused: [],
    });
    await expect(
      removeExtensionDatabase({ extensionId: "demo-ext", roles: ["demo_writer"] }, options),
    ).resolves.toEqual({ removedRoles: ["demo_writer"], removedSchemas: ["demo"] });
    expect(agent.calls("extensionDatabase.remove")[0]?.operation).toEqual({
      kind: "extensionDatabase.remove",
      extensionId: "demo-ext",
      roles: ["demo_writer"],
    });
    agent.result("extensionDatabase.remove", {
      removedRoles: [],
      removedSchemas: [],
      refused: [{ role: "stray_role", reason: "foreign-owner" }],
    });
    await expect(removeExtensionDatabase({ extensionId: "demo-ext" }, options)).rejects.toThrow(
      'Database role "stray_role" belongs to another extension',
    );
  });

  it("tells the admin to retry when a role was busy", async () => {
    agent.result("extensionDatabase.remove", {
      removedRoles: [],
      removedSchemas: [],
      refused: [{ role: "demo_writer", reason: "busy" }],
    });
    await expect(removeExtensionDatabase({ extensionId: "demo-ext" }, options)).rejects.toThrow(
      'Database role "demo_writer" is in use: another session, such as a running backup, held a lock on its data for longer than the removal may wait. Nothing was removed from it; remove the data again once that has finished',
    );
  });

  it("tells the admin to drop a kept previous database when a role still owns objects there", async () => {
    agent.result("extensionDatabase.remove", {
      removedRoles: [],
      removedSchemas: [],
      refused: [{ role: "demo_writer", reason: "elsewhere" }],
    });
    await expect(removeExtensionDatabase({ extensionId: "demo-ext" }, options)).rejects.toThrow(
      'Database role "demo_writer" still owns objects in another database, such as the openmapx__previous database a restore kept. Nothing was removed from it; drop the kept previous database first, then remove the data again',
    );
  });

  it("removes nothing, and asks the agent nothing, for an empty list of roles", async () => {
    await expect(
      removeExtensionDatabase({ extensionId: "demo-ext", roles: [] }, options),
    ).resolves.toEqual({ removedRoles: [], removedSchemas: [] });
    expect(agent.calls("extensionDatabase.remove")).toHaveLength(0);
  });

  it("hands the roles a refused run created before the refusal to the caller's rollback", async () => {
    agent.result("extensionDatabase.provision", {
      roles: [{ name: "demo_reader", created: true, schemas: ["demo_read"] }],
      refused: [{ role: "demo_writer", reason: "foreign-owner" }],
    });
    const error = await provisionExtensionDatabase("demo-ext", options).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ExtensionDatabaseRefusedError);
    expect(error).toBeInstanceOf(ExtensionPreflightError);
    expect((error as Error).message).toBe(
      'Database role "demo_writer" belongs to another extension',
    );
    expect((error as InstanceType<typeof ExtensionDatabaseRefusedError>).provisioned).toEqual([
      { name: "demo_reader", created: true, schemas: ["demo_read"] },
    ]);
  });

  it("distinguishes an empty rollback baseline from purging all retained data", async () => {
    removalResults();
    await removeExtensionVolumes("demo-ext", { ...options, keep: [] });
    expect(lastCall("extensionVolumes.remove")).toHaveProperty("keep", []);
    await removeExtensionVolumes("demo-ext", options);
    expect(lastCall("extensionVolumes.remove")).not.toHaveProperty("keep");
  });

  it("names a volume that is still in use or belongs to the platform", async () => {
    agent.result("extensionVolumes.remove", { removed: [], inUse: ["v1"], platformOwned: [] });
    await expect(removeExtensionVolumes("demo-ext", options)).rejects.toThrow(
      "Volume v1 is still in use",
    );
    agent.result("extensionVolumes.remove", { removed: [], inUse: [], platformOwned: ["v2"] });
    await expect(removeExtensionVolumes("demo-ext", options)).rejects.toThrow(
      "Volume v2 belongs to the platform",
    );
    agent.result("extensionVolumes.remove", { removed: ["v3"], inUse: [], platformOwned: [] });
    await expect(removeExtensionVolumes("demo-ext", options)).resolves.toEqual({
      removed: ["v3"],
    });
  });

  it("returns the networks still in use instead of refusing", async () => {
    agent.result("extensionNetworks.remove", { removed: ["n1"], inUse: ["n2"] });
    await expect(removeExtensionNetworks("demo-ext", options)).resolves.toEqual({
      removed: ["n1"],
      inUse: ["n2"],
    });
  });

  it("keeps the installer's preflight error the same class", () => {
    expect(installer.ExtensionPreflightError).toBe(ExtensionPreflightError);
  });
});
