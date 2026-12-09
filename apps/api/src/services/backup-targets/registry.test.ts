import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BackupTargetProvider,
  hasBackupTargetHost,
} from "@openmapx/integration-framework/backup-target";
import type { IntegrationContext } from "@openmapx/integration-framework/context";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createIntegrationHostTestApp as makeApp } from "../../__tests__/support/integration-host-environment.js";
import {
  getIntegration,
  initIntegrations,
  reloadIntegrations,
  shutdownIntegrations,
} from "../../integration-host.js";
import {
  activeBackupTarget,
  registerBackupTargetProvider,
  unregisterBackupTargetProvider,
} from "./registry";

type Captured = Record<string, IntegrationContext>;
const g = globalThis as typeof globalThis & {
  __omxBackupContexts?: Captured;
  __omxBackupProvider?: BackupTargetProvider;
};

const provider = (label: string): BackupTargetProvider => ({
  label: () => label,
  put: async (_name, _body, size) => ({ size }),
  get: async () => new ReadableStream(),
  list: async () => ({ objects: [], uploads: [] }),
  delete: async () => {},
  abortUpload: async () => {},
  check: async () => ({ lifecycleRule: "unchecked" }),
});

const BUILT_IN_MANIFEST = {
  version: "1.0.0",
  author: "Test",
  platform: "1.0",
  domains: ["knowledge"],
  quality: "built-in",
};

const CAPTURE =
  "globalThis.__omxBackupContexts = { ...globalThis.__omxBackupContexts, [ctx.id]: ctx };";

let root: string;

function writeIntegration(
  parent: string,
  id: string,
  manifest: Record<string, unknown>,
  entry: string,
  backend: string,
): void {
  const directory = join(root, parent, id);
  mkdirSync(join(directory, entry, ".."), { recursive: true });
  writeFileSync(join(directory, "manifest.json"), JSON.stringify({ id, ...manifest }));
  writeFileSync(join(directory, entry), backend);
}

function writeBuiltIn(id: string, body: string): void {
  writeIntegration(
    "built-in",
    id,
    BUILT_IN_MANIFEST,
    "index.js",
    `export function setup(ctx) { ${CAPTURE} ${body} }`,
  );
}

function captured(id: string): IntegrationContext {
  const ctx = g.__omxBackupContexts?.[id];
  if (!ctx) throw new Error(`integration ${id} did not capture its context`);
  return ctx;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omx-backup-targets-"));
  g.__omxBackupContexts = {};
  g.__omxBackupProvider = provider("S3 (test)");
});

afterEach(async () => {
  await shutdownIntegrations().catch(() => {});
  unregisterBackupTargetProvider("direct-a");
  rmSync(root, { recursive: true, force: true });
  delete g.__omxBackupContexts;
  delete g.__omxBackupProvider;
});

describe("backup target registry", () => {
  it("gives the registrar to built-in integrations only", async () => {
    writeBuiltIn("trusted", "");
    writeIntegration(
      "installed",
      "untrusted",
      {
        version: "1.0.0",
        platform: "1.0",
        author: "Test",
        license: "MIT",
        domains: ["knowledge"],
        quality: "community",
        backend: { entry: "dist/backend/index.mjs" },
      },
      "dist/backend/index.mjs",
      `export function setup(ctx) { ${CAPTURE} }`,
    );
    await initIntegrations(makeApp(), [
      { directory: join(root, "built-in"), isBuiltIn: true },
      { directory: join(root, "installed"), isBuiltIn: false },
    ]);

    const trusted = captured("trusted");
    expect(hasBackupTargetHost(trusted)).toBe(true);
    expect(hasBackupTargetHost(trusted) && trusted.backupTargets.http).toBe(trusted.http);
    const untrusted = captured("untrusted");
    expect(hasBackupTargetHost(untrusted)).toBe(false);
    expect("backupTargets" in untrusted).toBe(false);
  });

  it("makes the registered provider the active target until the integration shuts down", async () => {
    writeBuiltIn(
      "backup-target-test",
      "ctx.backupTargets.register(globalThis.__omxBackupProvider);",
    );
    expect(activeBackupTarget()).toBeNull();
    await initIntegrations(makeApp(), [{ directory: join(root, "built-in"), isBuiltIn: true }]);

    expect(activeBackupTarget()).toEqual({
      id: "backup-target-test",
      provider: g.__omxBackupProvider,
    });
    await shutdownIntegrations();
    expect(activeBackupTarget()).toBeNull();
  });

  it("keeps the target across a reload, with the new generation's provider", async () => {
    writeBuiltIn(
      "backup-target-test",
      "ctx.backupTargets.register(globalThis.__omxBackupProvider);",
    );
    await initIntegrations(makeApp(), [{ directory: join(root, "built-in"), isBuiltIn: true }]);
    const reloaded = provider("S3 (reloaded)");
    g.__omxBackupProvider = reloaded;
    await reloadIntegrations();

    expect(activeBackupTarget()).toEqual({ id: "backup-target-test", provider: reloaded });
  });

  it("refuses a second target", async () => {
    registerBackupTargetProvider("direct-a", provider("a"));
    expect(() => registerBackupTargetProvider("direct-b", provider("b"))).toThrow(
      "Only one backup target is supported",
    );
    unregisterBackupTargetProvider("direct-a");
    registerBackupTargetProvider("direct-b", provider("b"));
    unregisterBackupTargetProvider("direct-b");

    writeBuiltIn("first-target", "ctx.backupTargets.register(globalThis.__omxBackupProvider);");
    writeBuiltIn("second-target", "ctx.backupTargets.register(globalThis.__omxBackupProvider);");
    await initIntegrations(makeApp(), [{ directory: join(root, "built-in"), isBuiltIn: true }]);
    expect(getIntegration("second-target")).toMatchObject({
      enabled: false,
      loadError: { message: "Only one backup target is supported" },
    });
    expect(activeBackupTarget()?.id).toBe("first-target");
  });

  it("offers a target only while its integration is built in and enabled", () => {
    const a = provider("a");
    registerBackupTargetProvider("direct-a", a);
    expect(activeBackupTarget()).toBeNull();
    registerBackupTargetProvider("direct-a", a, { isBuiltIn: false, enabled: true });
    expect(activeBackupTarget()).toBeNull();
    const owner = { isBuiltIn: true, enabled: false };
    registerBackupTargetProvider("direct-a", a, owner);
    expect(activeBackupTarget()).toBeNull();
    owner.enabled = true;
    expect(activeBackupTarget()).toEqual({ id: "direct-a", provider: a });
  });
});
