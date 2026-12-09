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
  type BackupTargetOwner,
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

const directOwners: Array<[string, BackupTargetOwner]> = [];

/** An owner for a registration made without the host, removed after the test. */
function ownerOf(id: string, isBuiltIn = true, enabled = true) {
  const owner = { isBuiltIn, enabled };
  directOwners.push([id, owner]);
  return owner;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omx-backup-targets-"));
  g.__omxBackupContexts = {};
  g.__omxBackupProvider = provider("S3 (test)");
});

afterEach(async () => {
  await shutdownIntegrations().catch(() => {});
  for (const [id, owner] of directOwners.splice(0)) unregisterBackupTargetProvider(id, owner);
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
    expect("send" in trusted.http).toBe(true);
    const untrusted = captured("untrusted");
    expect(hasBackupTargetHost(untrusted)).toBe(false);
    expect("backupTargets" in untrusted).toBe(false);
    expect("send" in untrusted.http).toBe(false);
    expect(Object.isFrozen(untrusted.http)).toBe(true);
    expect(typeof untrusted.http.getStream).toBe("function");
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

  it("lets the newest generation win while the one it replaces shuts down", () => {
    const outgoing = ownerOf("direct-a");
    const incoming = ownerOf("direct-a");
    const old = provider("old");
    const next = provider("new");
    registerBackupTargetProvider("direct-a", old, outgoing);
    registerBackupTargetProvider("direct-a", next, incoming);
    expect(activeBackupTarget()).toEqual({ id: "direct-a", provider: next });
    unregisterBackupTargetProvider("direct-a", outgoing);
    expect(activeBackupTarget()).toEqual({ id: "direct-a", provider: next });
    unregisterBackupTargetProvider("direct-a", incoming);
    expect(activeBackupTarget()).toBeNull();
  });

  it("refuses a second target", async () => {
    const a = ownerOf("direct-a");
    registerBackupTargetProvider("direct-a", provider("a"), a);
    expect(() =>
      registerBackupTargetProvider("direct-b", provider("b"), ownerOf("direct-b")),
    ).toThrow("Only one backup target is supported");
    unregisterBackupTargetProvider("direct-a", a);
    const b = ownerOf("direct-b");
    registerBackupTargetProvider("direct-b", provider("b"), b);
    unregisterBackupTargetProvider("direct-b", b);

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
    const installed = ownerOf("direct-a", false, true);
    registerBackupTargetProvider("direct-a", a, installed);
    expect(activeBackupTarget()).toBeNull();
    unregisterBackupTargetProvider("direct-a", installed);
    const owner = ownerOf("direct-a", true, false);
    registerBackupTargetProvider("direct-a", a, owner);
    expect(activeBackupTarget()).toBeNull();
    owner.enabled = true;
    expect(activeBackupTarget()).toEqual({ id: "direct-a", provider: a });
  });
});
