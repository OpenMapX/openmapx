import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentStatePaths } from "../agent-state";
import {
  databaseSecretKey,
  PLATFORM_DATABASE_NAME,
  provisionedSecretKeys,
  readProvisionedDatabaseSecrets,
  type UnreadableRoleState,
} from "../provisioned-secrets";
import type { LoadedService } from "../types";

let root: string;
let infraDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-provisioned-secrets-"));
  infraDir = join(root, "infra", "docker");
  mkdirSync(infraDir, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function community(
  id: string,
  overrides: Record<string, unknown> = {},
  loaded: Partial<LoadedService> = {},
): LoadedService {
  return {
    manifest: {
      id,
      name: id,
      version: "1.0.0",
      platform: "1.0",
      quality: "community",
      container: {
        image: `ghcr.io/example/${id}`,
        tag: "1.0.0",
        digest: `sha256:${"a".repeat(64)}`,
        memory: "256m",
      },
      ...overrides,
    } as LoadedService["manifest"],
    directory: `/community/${id}`,
    isBuiltIn: false,
    enabled: true,
    ...loaded,
  };
}

const service = community(
  "demo",
  {
    requests: {
      database: { roles: [{ name: "demo_writer", privileges: ["create-schema:demo"] }] },
    },
  },
  { extension: { id: "demo-ext", approvedGrants: ["database-role:demo_writer"] } },
);

function writeRoleState(state: {
  role: string;
  extensionId: string;
  password: string;
  pending?: boolean;
}): void {
  const directory = agentStatePaths(infraDir).extensionDatabase;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(directory, `${state.role}.json`),
    `${JSON.stringify({
      version: 1,
      role: state.role,
      extensionId: state.extensionId,
      password: state.password,
      schemas: ["demo"],
      searchPath: ["demo", "extensions"],
      provisionedAt: new Date().toISOString(),
      ...(state.pending ? { pending: true, createdHere: true } : {}),
    })}\n`,
    { mode: 0o600 },
  );
}

describe("provisioned secrets", () => {
  it("names the keys the platform provisions", () => {
    const service = community(
      "demo",
      {
        requests: {
          database: {
            roles: [
              { name: "demo_writer", privileges: ["create-schema:demo"] },
              { name: "demo_reader", privileges: ["use-schema:demo"], connectionKey: "READ_URL" },
            ],
          },
        },
      },
      {
        extension: {
          id: "demo-ext",
          approvedGrants: ["database-role:demo_reader", "database-role:demo_writer"],
        },
      },
    );
    expect(provisionedSecretKeys(service)).toEqual(["DATABASE_URL", "READ_URL"]);
    expect(databaseSecretKey(service.manifest, "demo_reader")).toBe("READ_URL");
    expect(databaseSecretKey(service.manifest, "demo_writer")).toBe("DATABASE_URL");
  });

  it("names none without the grant, and none for a built-in", () => {
    expect(
      provisionedSecretKeys({
        ...service,
        extension: { id: "demo-ext", approvedGrants: [] },
      }),
    ).toEqual([]);
    expect(provisionedSecretKeys({ ...service, extension: undefined })).toEqual([]);
    expect(provisionedSecretKeys({ ...service, isBuiltIn: true })).toEqual([]);
  });

  it("composes the connection string from the agent's state", () => {
    writeRoleState({ role: "demo_writer", extensionId: "demo-ext", password: "ab".repeat(32) });
    expect(readProvisionedDatabaseSecrets(infraDir, [service]).get("demo")).toEqual({
      DATABASE_URL: `postgresql://demo_writer:${"ab".repeat(32)}@openmapx-postgis:5432/openmapx`,
    });
  });

  it.each([{ extensionId: "other-ext" }, { pending: true }])(
    "ignores state with %j",
    (override) => {
      writeRoleState({
        role: "demo_writer",
        extensionId: "demo-ext",
        password: "ab".repeat(32),
        ...override,
      });
      expect(readProvisionedDatabaseSecrets(infraDir, [service]).get("demo")).toBeUndefined();
    },
  );

  it("refuses a state file another user could have written", () => {
    writeRoleState({ role: "demo_writer", extensionId: "demo-ext", password: "ab".repeat(32) });
    const file = join(agentStatePaths(infraDir).extensionDatabase, "demo_writer.json");
    const content = readFileSync(file);
    rmSync(file);
    writeFileSync(file, content, { mode: 0o644 });
    expect(() => readProvisionedDatabaseSecrets(infraDir, [service])).toThrow(
      "Extension database state unavailable",
    );
  });

  it("reports an unreadable state file and reads the other extensions' roles", () => {
    writeRoleState({ role: "demo_writer", extensionId: "demo-ext", password: "ab".repeat(32) });
    writeRoleState({ role: "other_writer", extensionId: "other-ext", password: "cd".repeat(32) });
    const file = join(agentStatePaths(infraDir).extensionDatabase, "demo_writer.json");
    const content = readFileSync(file);
    rmSync(file);
    writeFileSync(file, content, { mode: 0o644 });
    const other = community(
      "other",
      {
        requests: {
          database: { roles: [{ name: "other_writer", privileges: ["create-schema:other"] }] },
        },
      },
      { extension: { id: "other-ext", approvedGrants: ["database-role:other_writer"] } },
    );
    const unreadable: UnreadableRoleState[] = [];
    const secrets = readProvisionedDatabaseSecrets(infraDir, [service, other], unreadable);
    expect(secrets.get("demo")).toBeUndefined();
    expect(secrets.get("other")).toEqual({
      DATABASE_URL: `postgresql://other_writer:${"cd".repeat(32)}@openmapx-postgis:5432/openmapx`,
    });
    expect(unreadable).toEqual([
      { serviceId: "demo", extensionId: "demo-ext", role: "demo_writer", file },
    ]);
  });

  it("names the database PostGIS creates", () => {
    const postgis = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "../../../../../services/postgis/service.json"),
        "utf8",
      ),
    ) as { container: { environment: Record<string, string> } };
    expect(PLATFORM_DATABASE_NAME).toBe(postgis.container.environment.POSTGRES_DB);
  });
});
