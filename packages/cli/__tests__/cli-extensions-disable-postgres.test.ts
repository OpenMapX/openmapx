import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createMigratedPostgresContainer } from "../../../apps/api/src/test/postgres-fixture";
import { heldTargets } from "../../core/src/build-artifacts/__fixtures__/held-targets";
import { disableExtensionOffline } from "../src/commands/extensions-offline";
import { withHostTargets } from "../src/lib/host-effect";

const host = vi.hoisted(() => ({ psql: vi.fn(), stop: vi.fn() }));
vi.mock("@openmapx/core/server", async (original) => {
  const actual = await original<typeof import("@openmapx/core/server")>();
  return {
    ...actual,
    services: {
      ...actual.services,
      loadRecordedCommunityState: () => ({
        services: [
          {
            service: {
              manifest: { id: "demo-service" },
              extension: { id: "demo" },
              isBuiltIn: false,
            },
          },
        ],
        incompatible: [],
      }),
    },
  };
});
vi.mock("../src/lib/docker", () => ({
  dockerCompose: async () => ({ exitCode: 0, stdout: "postgis\n" }),
  dockerDaemonReachable: async () => true,
}));
vi.mock("../src/release-helper/plan", () => ({
  stackContainers: async () => [
    { serviceId: "postgis", containerId: "a".repeat(64) },
    { serviceId: "demo-service", containerId: "b".repeat(64) },
    { serviceId: "another", containerId: "c".repeat(64) },
  ],
}));
vi.mock("../src/release-helper/render", () => ({ helperDocker: host.stop }));
vi.mock("execa", async (original) => ({
  ...(await original<typeof import("execa")>()),
  execa: host.psql,
}));

describe.runIf(process.env.OPENMAPX_RUN_DATABASE_TESTS === "1")("offline extension disable", () => {
  let fixture: Awaited<ReturnType<typeof createMigratedPostgresContainer>>;
  let root: string;
  beforeAll(async () => {
    fixture = await createMigratedPostgresContainer();
    root = mkdtempSync(join(tmpdir(), "openmapx-offline-disable-"));
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
    mkdirSync(join(root, "infra/docker"), { recursive: true });
    mkdirSync(join(root, "services/postgis"), { recursive: true });
    copyFileSync(
      join(import.meta.dirname, "../../../services/postgis/service.json"),
      join(root, "services/postgis/service.json"),
    );
    vi.stubEnv("OPENMAPX_ROOT_DIR", root);
    // Send the command's actual COPY stream to psql on the disposable database.
    const { execa } = await vi.importActual<typeof import("execa")>("execa");
    host.psql.mockImplementation(
      async (cmd: string, args: string[], options: { input: string }) => {
        expect(cmd).toBe("docker");
        const start = args.indexOf("psql");
        expect(start).toBeGreaterThan(0);
        const client = args.slice(start).map((arg) => (arg === "openmapx" ? "openmapx_test" : arg));
        return execa("docker", ["exec", "-i", fixture.container.getId(), ...client], {
          input: options.input,
        });
      },
    );
  }, 180_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true });
    await fixture?.stop();
  });
  it("commits the disable and host audit before stopping its own service under the lease", async () => {
    const { sql } = fixture;
    await sql`INSERT INTO installed_extension (last_operation_id, manifest, id,name,installed_version) VALUES ('tx', '{}', 'demo','Demo','1.0.0'),('tx', '{}', 'other','Other','1.0.0')`;
    await sql`INSERT INTO installed_extension_component (extension_id,kind,component_id) VALUES
      ('demo','service','demo-service'), ('demo','integration','demo-handler'), ('other','service','another')`;
    host.stop.mockImplementationOnce(async () => {
      expect(heldTargets(join(root, "infra/docker"))).toEqual(["api", "demo-service", "postgis"]);
      expect(await sql`SELECT id,enabled FROM installed_extension ORDER BY id`).toEqual([
        { id: "demo", enabled: false },
        { id: "other", enabled: true },
      ]);
      expect(
        await sql`SELECT actor_user_id,details FROM admin_audit_log WHERE action='extension.disable' AND target_id='demo'`,
      ).toEqual([
        {
          actor_user_id: null,
          details: { origin: "host", offline: true, operationId: `txn1_${"b".repeat(24)}` },
        },
      ]);
    });
    expect(
      await withHostTargets(
        { kind: "extension.disable", targets: ["api", "postgis", "demo-service"] },
        () => disableExtensionOffline("demo", `txn1_${"b".repeat(24)}`),
      ),
    ).toBe(0);
    expect(host.stop).toHaveBeenCalledExactlyOnceWith(["container", "stop", "b".repeat(64)]);
    expect(heldTargets(join(root, "infra/docker"))).toEqual([]);
    expect(await disableExtensionOffline("missing", `txn1_${"b".repeat(24)}`)).toBe(1);
    expect(host.stop).toHaveBeenCalledTimes(1);
    expect(await disableExtensionOffline("demo", `txn1_${"b".repeat(24)}`)).toBe(0);
    expect(
      await sql`SELECT target_id FROM admin_audit_log WHERE action='extension.disable'`,
    ).toEqual([{ target_id: "demo" }]);
  }, 30_000);
});
