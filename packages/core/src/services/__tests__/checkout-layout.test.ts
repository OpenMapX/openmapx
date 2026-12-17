import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentStatePaths } from "../agent-state";
import { prepareAgentStores } from "../agent-stores";
import { BACKUP_CHECKS_FILE, readBackupChecks } from "../backup-checks";
import { checkoutMountedAt } from "../checkout-layout";
import { acquireConfigurationOwnership } from "../configuration-ownership";
import {
  integrationRecordsDirectory,
  readIntegrationRecords,
  readIntegrationRecordsAt,
} from "../integration-records";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    chmodSync(join(root, "infra", "docker"), 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * What a process sees: the host CLI's whole checkout, or the operations
 * agent's mounts, only infra/docker with its runtime directories at the same
 * paths.
 */
function stack(layout: "checkout" | "narrow") {
  const root = mkdtempSync(join(tmpdir(), `openmapx-layout-${layout}-`));
  roots.push(root);
  const infraDir = join(root, "infra", "docker");
  mkdirSync(agentStatePaths(infraDir).directory, { recursive: true, mode: 0o700 });
  if (layout === "checkout")
    mkdirSync(join(root, "services", "traefik", "config", "dynamic"), { recursive: true });
  return { root, infraDir };
}

describe("the checkout, as the operations agent tells", () => {
  it("is there when its services directory is, and not through a link", () => {
    expect(checkoutMountedAt(stack("checkout").infraDir)).toBe(true);
    const narrow = stack("narrow");
    expect(checkoutMountedAt(narrow.infraDir)).toBe(false);
    symlinkSync(stack("checkout").root, join(narrow.root, "services"));
    expect(checkoutMountedAt(narrow.infraDir)).toBe(false);
  });

  it("moves prior verification history once without replacing newer checks", () => {
    const { infraDir } = stack("checkout");
    const old = join(agentStatePaths(infraDir).directory, "backup-checks.json");
    const at = "2026-11-12T10:00:00.000Z";
    const history = JSON.stringify({
      version: 1,
      backups: {
        latest: { components: ["a".repeat(64)], integrity: { ok: false, at }, restoreTest: null },
      },
      lastPrune: { ok: true, at },
      restoreTests: [],
      futureField: true,
    });
    writeFileSync(old, history);
    prepareAgentStores(infraDir);
    expect(existsSync(old)).toBe(false);
    expect(readBackupChecks(infraDir).backups.latest?.integrity?.ok).toBe(false);
    writeFileSync(old, "older");
    prepareAgentStores(infraDir);
    expect(readFileSync(join(infraDir, BACKUP_CHECKS_FILE), "utf8")).toBe(history);
  });

  it("without it, the agent's stores start empty and owner-only, and a link is refused", () => {
    const { infraDir } = stack("narrow");
    const paths = agentStatePaths(infraDir);
    prepareAgentStores(infraDir);
    chmodSync(paths.community, 0o755);
    prepareAgentStores(infraDir);
    for (const store of [
      paths.community,
      paths.customIntegrations,
      integrationRecordsDirectory(infraDir),
    ]) {
      expect(readdirSync(store)).toEqual([]);
      expect(statSync(store).mode & 0o777).toBe(0o700);
    }
    rmSync(paths.customIntegrations, { recursive: true });
    symlinkSync(stack("narrow").root, paths.customIntegrations);
    expect(() => prepareAgentStores(infraDir)).toThrow(/is not its own directory/);
  });

  it("allows a fresh host without records but requires a real directory at the API mount", () => {
    const { infraDir } = stack("narrow");
    const directory = integrationRecordsDirectory(infraDir);
    expect(readIntegrationRecords(infraDir)).toEqual({ records: new Map(), unreadable: [] });
    expect(() => readIntegrationRecordsAt(directory)).toThrow(
      expect.objectContaining({ code: "ENOENT" }),
    );
    symlinkSync(stack("narrow").root, directory);
    expect(() => prepareAgentStores(infraDir)).toThrow(/is not its own directory/);
    expect(() => readIntegrationRecordsAt(directory)).toThrow(/directory rejected/);
  });

  it("without it, a writer takes only the lock in the agent's state, so a read-only infra/docker is no obstacle", async () => {
    const { infraDir } = stack("narrow");
    chmodSync(infraDir, 0o555);
    const release = await acquireConfigurationOwnership(infraDir);
    release();
  });
});
