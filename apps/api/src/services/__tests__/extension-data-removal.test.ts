import type { OpsOperation } from "@openmapx/core/ops";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JobContext } from "../job-runner";

const fake = vi.hoisted(() => ({
  results: new Map<string, unknown>(),
  operations: [] as Array<{ operation: OpsOperation; keyNamespace: string; operationKey?: string }>,
  ps: [] as Array<{ service: string; state: string }>,
}));

vi.mock("../admin-job-ops", () => ({
  executeAdminJobOperation: vi.fn(
    async (
      _ctx: JobContext,
      operation: OpsOperation,
      keyNamespace: string,
      options: { operationKey?: string } = {},
    ) => {
      fake.operations.push({ operation, keyNamespace, operationKey: options.operationKey });
      if (!fake.results.has(operation.kind)) throw new Error(`No result for ${operation.kind}`);
      return fake.results.get(operation.kind);
    },
  ),
}));
vi.mock("../../utils/docker-compose", () => ({
  dockerComposePs: vi.fn(async () => fake.ps),
}));

const {
  ExtensionDatabaseRefusedError,
  provisionExtensionDatabase,
  removeExtensionDatabase,
  removeExtensionNetworks,
  removeExtensionVolumes,
} = await import("../extension-data-removal");
const { ExtensionPreflightError } = await import("../extension-errors");
const installer = await import("../extension-installer");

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
  stackStatus([{ serviceId: "postgis", state: "running" }]);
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
      'Database role "demo_writer" is in use: another session, such as a running backup, held a lock on its data for two minutes. Nothing was removed from it; remove the data again once that has finished',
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
