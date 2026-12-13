import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAttentionMocks,
  createIntegrationHostTestApp as makeHostApp,
} from "../../__tests__/support/integration-host-environment.js";
import { installAdminRouteMocks } from "./admin-test-helpers.js";

const { requireAdmin, writeAuditLog } = installAdminRouteMocks();

const { getIntegration, initIntegrations, shutdownIntegrations } = await import(
  "../../integration-host.js"
);
const { initSafeMode, isSafeModeActive } = await import("../../safe-mode.js");
const { adminSafeModeRoute } = await import("../admin-safe-mode.js");

let parent: string;
let runtimeDir: string;
let app: FastifyInstance;

function writeInstalled(id: string) {
  const directory = join(parent, "installed", id);
  mkdirSync(join(directory, "dist", "backend"), { recursive: true });
  writeFileSync(
    join(directory, "manifest.json"),
    JSON.stringify({
      id,
      version: "1.0.0",
      platform: "1.0",
      license: "MIT",
      domains: ["knowledge"],
      quality: "community",
      backend: { entry: "dist/backend/index.mjs" },
    }),
  );
  writeFileSync(
    join(directory, "dist", "backend", "index.mjs"),
    `// admin safe mode ${parent}\nexport function setup() {}\n`,
  );
}

beforeEach(async () => {
  parent = mkdtempSync(join(tmpdir(), "omx-admin-safe-mode-"));
  runtimeDir = join(parent, "runtime");
  mkdirSync(runtimeDir);
  vi.stubEnv("OPENMAPX_INTEGRATION_CODE_CACHE_DIR", join(parent, "code-cache"));
  writeInstalled("installed-demo");
  app = Fastify({ logger: false });
  await app.register(adminSafeModeRoute, { prefix: "/api" });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  await shutdownIntegrations();
  initSafeMode({}, runtimeDir);
  vi.unstubAllEnvs();
  rmSync(parent, { recursive: true, force: true });
  vi.clearAllMocks();
});

async function boot(env: NodeJS.ProcessEnv, file: string | null) {
  if (file !== null) writeFileSync(join(runtimeDir, "safe-mode.json"), file);
  initSafeMode(env, runtimeDir);
  await initIntegrations(makeHostApp(), [
    { directory: join(parent, "installed"), isBuiltIn: false },
  ]);
}

describe("safe mode administration", () => {
  it("reports the state", async () => {
    await boot({}, '{"mode":"automatic","integrationId":"installed-demo"}');

    const response = await app.inject({ method: "GET", url: "/api/admin/safe-mode" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      active: true,
      reason: "automatic",
      integrationId: "installed-demo",
    });
  });

  it.each([
    ["operator", '{"mode":"operator"}'],
    ["automatic", '{"mode":"automatic","integrationId":"installed-demo"}'],
    ["unreadable", "invalid marker"],
    ["environment", null],
  ] as const)(
    "keeps %s safe mode active after a signed-in Admin tries to leave",
    async (_, file) => {
      await boot(file === null ? { OPENMAPX_SAFE_MODE: "1" } : {}, file);
      const marker = join(runtimeDir, "boot-marker.json");
      const crashes = JSON.stringify({ uncleanExits: [{ at: 123 }] });
      writeFileSync(marker, crashes);
      const state = await app.inject({ method: "GET", url: "/api/admin/safe-mode" });
      expect(state.statusCode).toBe(200);
      expect(state.json().active).toBe(true);
      const request = { method: "POST" as const, url: "/api/admin/safe-mode/leave" };
      const response = await app.inject(request);

      expect(response.statusCode).toBe(404);
      expect(app.findRoute(request)).toBeNull();
      if (file !== null)
        expect(readFileSync(join(runtimeDir, "safe-mode.json"), "utf8")).toBe(file);
      expect(readFileSync(marker, "utf8")).toBe(crashes);
      expect(getIntegration("installed-demo")?.loadState).toBe("safe-mode");
      expect(isSafeModeActive()).toBe(true);
      expect(getAttentionMocks().resolveAttention).not.toHaveBeenCalledWith("safe-mode");
      expect(writeAuditLog).not.toHaveBeenCalled();
      const listed = await app.inject({ method: "GET", url: "/api/admin/safe-mode" });
      expect(listed.json()).toEqual(state.json());
    },
  );

  it("requires an admin session to read status", async () => {
    await boot({}, '{"mode":"operator"}');
    requireAdmin.mockRejectedValueOnce(
      Object.assign(new Error("Authentication required"), { statusCode: 401 }),
    );
    expect((await app.inject({ method: "GET", url: "/api/admin/safe-mode" })).statusCode).toBe(401);
    expect(existsSync(join(runtimeDir, "safe-mode.json"))).toBe(true);
    expect(isSafeModeActive()).toBe(true);
  });
});
