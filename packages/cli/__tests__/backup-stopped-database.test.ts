import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dockerCompose, listReadyServices } from "../src/lib/backup-common";
import { runDueBackup } from "../src/lib/backup-schedule";
import { writeRecoveryKitSources } from "./helpers/recovery-kit-sources";

vi.mock("../src/lib/backup-common", async (original) => ({
  ...(await original<typeof import("../src/lib/backup-common")>()),
  dockerCompose: vi.fn(),
  listReadyServices: vi.fn(),
}));

let root: string;
let claims: string[];
const create = vi.fn(async () => undefined);
const run = () =>
  runDueBackup(
    root,
    {
      create,
      discover: async () => [
        { id: "postgis", volumes: [{ mode: "pg_dump" }] },
        { id: "dawarich-postgis", volumes: [{ mode: "pg_dump" }] },
        { id: "photon", volumes: [{ mode: "tar" }] },
      ],
      remove: vi.fn(),
      prune: async () => undefined,
      restoreTest: async () => null,
    },
    () => new Date("2026-03-16T06:00:00Z"),
  );

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-stopped-database-"));
  const infraDir = join(root, "infra", "docker");
  mkdirSync(join(infraDir, "state"), { recursive: true, mode: 0o700 });
  writeRecoveryKitSources(infraDir);
  writeFileSync(join(infraDir, ".env"), "BACKUPS_SCHEDULE_TIME=04:23\n", { mode: 0o600 });
  writeFileSync(join(infraDir, "state", "instance-id"), "4c1f3a52-8d0e-4b7a-9e21-6f5d8c3b2a10", {
    mode: 0o600,
  });
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  claims = [];
  vi.mocked(dockerCompose).mockImplementation(async (_ctx, args) => {
    const sql = args.at(-1) ?? "";
    if (sql.includes("backup.copy.run")) return '{"reading":[]}';
    if (!sql.includes("WITH due AS"))
      return sql.includes("UPDATE") ? "6f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b" : "null";
    // The slot is due: the claim takes it unless its insert selects nothing.
    claims.push(sql);
    return sql.includes("FROM due WHERE false") ? "busy" : "6f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b";
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  create.mockClear();
  rmSync(root, { recursive: true, force: true });
});

it("defers the due backup without spending its slot while a database it dumps is stopped", async () => {
  const warnings = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(listReadyServices).mockResolvedValue(new Set(["postgis"]));
  await expect(run()).resolves.toBe("deferred");
  expect(create).not.toHaveBeenCalled();
  expect(claims).toEqual([expect.stringContaining("FROM due WHERE false")]);
  const warning = warnings.mock.calls.flat().join("\n");
  expect(warning).toContain("dawarich-postgis not running");
  expect(warning).not.toContain("photon");

  vi.mocked(listReadyServices).mockResolvedValue(new Set(["postgis", "dawarich-postgis"]));
  await expect(run()).resolves.toBe("created");
  expect(create).toHaveBeenCalledTimes(1);
});
