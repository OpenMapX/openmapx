import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const host = {
  integrationName: vi.fn((_id: string): string | undefined => undefined),
};

const attention = vi.hoisted(() => ({
  raiseAttention: vi.fn(async () => "inserted"),
  resolveAttention: vi.fn(async () => {}),
}));
vi.mock("../services/attention.js", () => attention);

import {
  apiRuntimeDirectory,
  beginBoot,
  getSafeMode,
  initSafeMode,
  isSafeModeActive,
  markIntegrationLoading,
  readSafeMode,
  setSafeModeHost,
  syncSafeModeAttention,
} from "../safe-mode.js";

let runtimeDir: string;

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "omx-safe-mode-"));
  setSafeModeHost({
    integrationName: (id) => host.integrationName(id),
  });
});

afterEach(() => {
  rmSync(runtimeDir, { recursive: true, force: true });
  initSafeMode({}, runtimeDir);
  vi.clearAllMocks();
});

describe("readSafeMode", () => {
  it.each([
    [{ OPENMAPX_SAFE_MODE: "1" }, null, { active: true, reason: "env", integrationId: null }],
    [{}, '{"mode":"operator"}', { active: true, reason: "operator", integrationId: null }],
    [
      {},
      '{"mode":"automatic","integrationId":"acme"}',
      { active: true, reason: "automatic", integrationId: "acme" },
    ],
    [
      {},
      '{"mode":"automatic","integrationId":null}',
      { active: true, reason: "automatic", integrationId: null },
    ],
    [{}, "not json", { active: true, reason: "operator", integrationId: null }],
    [{ OPENMAPX_SAFE_MODE: "0" }, null, { active: false, reason: null, integrationId: null }],
  ])("reads %j with file %j", (env, file, expected) => {
    if (file !== null) writeFileSync(join(runtimeDir, "safe-mode.json"), file);
    expect(readSafeMode(env, runtimeDir)).toEqual(expected);
  });

  it.each([
    ['{"mode":"automatic"}'],
    ['{"mode":"automatic","integrationId":42}'],
    ['{"mode":"automatic","integrationId":""}'],
    ['{"mode":"automatic","integrationId":"Not An Id"}'],
    ['{"mode":"other"}'],
    ["null"],
    ["[]"],
  ])("counts the malformed file %s as the operator's", (file) => {
    writeFileSync(join(runtimeDir, "safe-mode.json"), file);
    expect(readSafeMode({}, runtimeDir)).toEqual({
      active: true,
      reason: "operator",
      integrationId: null,
    });
  });

  it.skipIf(process.getuid?.() === 0)("counts an unreadable file as the operator's", () => {
    const path = join(runtimeDir, "safe-mode.json");
    writeFileSync(path, '{"mode":"automatic","integrationId":"acme"}');
    chmodSync(path, 0o000);
    expect(readSafeMode({}, runtimeDir)).toEqual({
      active: true,
      reason: "operator",
      integrationId: null,
    });
  });

  it("lets the environment win over the file", () => {
    writeFileSync(join(runtimeDir, "safe-mode.json"), '{"mode":"automatic","integrationId":"a"}');
    expect(readSafeMode({ OPENMAPX_SAFE_MODE: "1" }, runtimeDir).reason).toBe("env");
  });

  it("is off without the variable and without the file", () => {
    expect(readSafeMode({}, join(runtimeDir, "missing"))).toEqual({
      active: false,
      reason: null,
      integrationId: null,
    });
  });
});

describe("apiRuntimeDirectory", () => {
  it("uses the configured directory", () => {
    expect(apiRuntimeDirectory({ OPENMAPX_API_RUNTIME_DIR: "/srv/runtime" })).toBe("/srv/runtime");
  });

  it("uses the container's directory in production", () => {
    expect(apiRuntimeDirectory({ NODE_ENV: "production" })).toBe("/var/lib/openmapx/runtime");
  });

  it("keeps host development's files in the checkout, not in the shared temporary directory", () => {
    const repository = join(import.meta.dirname, "..", "..", "..", "..");
    const directory = apiRuntimeDirectory({});
    expect(directory).toBe(join(repository, "infra", "docker", "state", "api-runtime"));
    for (const temporary of [tmpdir(), realpathSync(tmpdir())])
      expect(directory.startsWith(`${temporary}${sep}`)).toBe(false);
  });

  it("is ignored in development checkouts by git and by the Docker context", () => {
    const repository = join(import.meta.dirname, "..", "..", "..", "..");
    for (const file of [".gitignore", ".dockerignore"])
      expect(readFileSync(join(repository, file), "utf8").split("\n")).toContain(
        "infra/docker/state/",
      );
  });

  it("is the directory the api service mounts read-write from the host and the image creates", () => {
    const repository = join(import.meta.dirname, "..", "..", "..", "..");
    const manifest = JSON.parse(
      readFileSync(join(repository, "services", "api", "service.json"), "utf8"),
    ) as {
      container: { environment: Record<string, string> };
      bindMounts: Array<{ source: string; target: string; readOnly?: boolean }>;
    };
    const target = manifest.container.environment.OPENMAPX_API_RUNTIME_DIR;
    expect(target).toBe("/var/lib/openmapx/runtime");
    expect(apiRuntimeDirectory({ ...manifest.container.environment, NODE_ENV: "production" })).toBe(
      target,
    );
    expect(manifest.bindMounts).toContainEqual({
      source: "@infra:state/api/runtime",
      target,
      readOnly: false,
    });
    expect(manifest.container.environment.OPENMAPX_SAFE_MODE).toBe("${OPENMAPX_SAFE_MODE:-}");
    expect(readFileSync(join(repository, "apps", "api", "Dockerfile"), "utf8")).toMatch(
      /RUN mkdir -p [^&]*\/var\/lib\/openmapx\/runtime(?:\s|$)/,
    );
  });
});

describe("the process's safe mode", () => {
  it("is set at boot and read back", () => {
    writeFileSync(join(runtimeDir, "safe-mode.json"), '{"mode":"operator"}');
    expect(initSafeMode({}, runtimeDir)).toEqual({
      active: true,
      reason: "operator",
      integrationId: null,
    });
    expect(getSafeMode()).toEqual({ active: true, reason: "operator", integrationId: null });
    expect(isSafeModeActive()).toBe(true);
  });

  it("ignores the file in a runtime directory the boot refused", () => {
    const target = join(runtimeDir, "elsewhere");
    mkdirSync(target);
    writeFileSync(join(target, "safe-mode.json"), '{"mode":"operator"}');
    const link = join(runtimeDir, "link");
    symlinkSync(target, link);
    beginBoot(link, new Date());
    expect(initSafeMode({}, link)).toEqual({ active: false, reason: null, integrationId: null });
    expect(initSafeMode({ OPENMAPX_SAFE_MODE: "1" }, link)).toEqual({
      active: true,
      reason: "env",
      integrationId: null,
    });
    expect(initSafeMode({}, target).reason).toBe("operator");
  });

  it("is not changed by the file after boot", () => {
    initSafeMode({}, runtimeDir);
    writeFileSync(join(runtimeDir, "safe-mode.json"), '{"mode":"operator"}');
    expect(isSafeModeActive()).toBe(false);
  });
});

describe("syncSafeModeAttention", () => {
  const item = {
    key: "safe-mode",
    code: "safe-mode",
    params: { mode: expect.any(String) },
    severity: "warning",
    source: "safe-mode",
    title: "Safe mode is on",
    action: { label: "View safe mode details", href: "/admin/integrations" },
  };

  it("raises the item with the integration's name while safe mode is automatic", async () => {
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(
      join(runtimeDir, "safe-mode.json"),
      '{"mode":"automatic","integrationId":"acme"}',
    );
    initSafeMode({}, runtimeDir);
    host.integrationName.mockReturnValue("Acme Places");

    await syncSafeModeAttention();

    expect(attention.raiseAttention).toHaveBeenCalledWith({
      ...item,
      params: { mode: "automatic" },
      title: "Safe mode after repeated crashes",
      detail: expect.stringMatching(/Acme Places.*openmapx control safe-mode off/),
    });
    expect(attention.resolveAttention).not.toHaveBeenCalled();
  });

  it.each([
    [{ OPENMAPX_SAFE_MODE: "1" }, null, "Safe mode is on", "OPENMAPX_SAFE_MODE"],
    [{ OPENMAPX_SAFE_MODE: "1" }, null, "Safe mode is on", "then run openmapx compose up"],
    [{ OPENMAPX_SAFE_MODE: "1" }, null, "Safe mode is on", "Ask the host operator"],
    [
      { OPENMAPX_SAFE_MODE: "1" },
      null,
      "Safe mode is on",
      "disabled services are no longer selected",
    ],
    [{}, '{"mode":"operator"}', "Safe mode is on", "openmapx control safe-mode off"],
    [
      {},
      '{"mode":"automatic","integrationId":null}',
      "Safe mode after repeated crashes",
      "openmapx control safe-mode off",
    ],
  ])("names the reason for %j with file %j", async (env, file, title, text) => {
    if (file) writeFileSync(join(runtimeDir, "safe-mode.json"), file);
    initSafeMode(env, runtimeDir);

    await syncSafeModeAttention();

    expect(attention.raiseAttention).toHaveBeenCalledWith({
      ...item,
      title,
      detail: expect.stringContaining(text),
    });
  });

  it("raises a fresh item at the boot that entered automatic safe mode", async () => {
    for (const seconds of [0, 60, 120]) {
      beginBoot(runtimeDir, new Date(Date.UTC(2026, 10, 27, 10, 0, seconds)));
      markIntegrationLoading("acme", "setup");
    }
    expect(beginBoot(runtimeDir, new Date(Date.UTC(2026, 10, 27, 10, 3, 0)))).toEqual({
      enterSafeMode: true,
      integrationId: "acme",
    });
    initSafeMode({}, runtimeDir);
    const order: string[] = [];
    attention.resolveAttention.mockImplementationOnce(async () => {
      order.push("resolve");
    });
    attention.raiseAttention.mockImplementationOnce(async () => {
      order.push("raise");
      return "inserted";
    });

    await syncSafeModeAttention();

    // An acknowledged item would otherwise keep its earlier texts.
    expect(order).toEqual(["resolve", "raise"]);
    expect(attention.raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Safe mode after repeated crashes" }),
    );
  });

  it("raises the same texts at every boot", async () => {
    writeFileSync(join(runtimeDir, "safe-mode.json"), '{"mode":"operator"}');
    initSafeMode({}, runtimeDir);
    await syncSafeModeAttention();
    initSafeMode({}, runtimeDir);
    await syncSafeModeAttention();
    const [first, second] = attention.raiseAttention.mock.calls as unknown as unknown[][];
    expect(second).toEqual(first);
  });

  it("resolves the item outside safe mode", async () => {
    initSafeMode({}, runtimeDir);
    await syncSafeModeAttention();
    expect(attention.resolveAttention).toHaveBeenCalledWith("safe-mode");
    expect(attention.raiseAttention).not.toHaveBeenCalled();
  });

  it("does not reject when the attention list cannot be written", async () => {
    initSafeMode({ OPENMAPX_SAFE_MODE: "1" }, runtimeDir);
    attention.raiseAttention.mockRejectedValueOnce(new Error("db down"));
    await expect(syncSafeModeAttention()).resolves.toBeUndefined();
  });
});
