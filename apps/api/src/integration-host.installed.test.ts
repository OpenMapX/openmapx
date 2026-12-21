/**
 * The API checks installed files against recorded digests on every load.
 * Only explicitly trusted development checkouts can skip the records.
 */

import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HttpClient } from "@openmapx/integration-framework";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIntegrationHostTestApp as makeApp } from "./__tests__/support/integration-host-environment.js";
import { integrationFileCache } from "./integration-file-cache";
import {
  type AgentInstalledIntegration,
  getIntegration,
  initIntegrations,
  reloadIntegrations,
  setInstalledIntegrationResolver,
  shutdownIntegrations,
} from "./integration-host.js";
import { describedFile } from "./integration-web-files";
import { processLogger } from "./process-logger";
import { readLoadableIntegrations } from "./services/agent-integrations";
import { getServiceRegistry, resolveRequiresForIntegration } from "./services/service-registry";

const MANIFEST = {
  id: "delta",
  version: "1.0.0",
  platform: "1.0",
  author: "Test",
  license: "MIT",
  domains: ["knowledge"],
  quality: "community",
  configSchema: {
    properties: { greeting: { type: "string", default: "from-default" } },
  },
  frontend: {
    mapLayer: false,
    legend: false,
    layerSelector: { group: "map-details", labelKey: "delta", preview: "preview.svg" },
  },
};
const PREVIEW = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';

let root: string;
let directory: string;

function write(path: string, content: string): void {
  mkdirSync(join(directory, path, ".."), { recursive: true });
  writeFileSync(join(directory, path), content);
}

/** Installation digests for the files currently in the integration directory. */
function recordedFiles(): Array<{ path: string; sha256: string }> {
  const files: Array<{ path: string; sha256: string }> = [];
  const visit = (relativeDirectory: string) => {
    for (const entry of readdirSync(join(directory, relativeDirectory), { withFileTypes: true })) {
      const path = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(path);
      else
        files.push({
          path,
          sha256: createHash("sha256")
            .update(readFileSync(join(directory, path)))
            .digest("hex"),
        });
    }
  };
  visit("");
  return files;
}

function resolveInstalled(installed: AgentInstalledIntegration[] | null) {
  const resolver = vi.fn(async () => installed);
  setInstalledIntegrationResolver(
    resolver,
    async (id, child) => ["weather-package", "another-package"].includes(id) && child === "delta",
  );
  return resolver;
}

async function start() {
  const app = makeApp();
  await initIntegrations(app, [{ directory: root, isBuiltIn: false }]);
  return app;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omx-installed-integrations-"));
  directory = join(root, "delta");
  write("manifest.json", JSON.stringify(MANIFEST));
  write("strings/en.json", JSON.stringify({ title: "Delta" }));
  write("strings/de.json", JSON.stringify({ title: "Delta (de)" }));
  write("preview.svg", PREVIEW);
  write("config.json", JSON.stringify({ greeting: "from-config-json" }));
});

afterEach(async () => {
  setInstalledIntegrationResolver(null);
  await shutdownIntegrations().catch(() => {});
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("installed integrations in a development checkout", () => {
  it("scopes private access to the agent-recorded package and retires pooled clients on reload and shutdown", async () => {
    const server = createServer((_req, res) =>
      res.writeHead(200, { "content-type": "application/json" }).end("{}"),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const registryMock = vi.mocked(getServiceRegistry);
    const requiresMock = vi.mocked(resolveRequiresForIntegration);
    registryMock.mockReturnValue({
      list: () => [{ manifest: { id: "engine" }, extension: { id: "weather-package" } }],
    } as ReturnType<typeof getServiceRegistry>);
    requiresMock.mockReturnValue(
      new Map([["engine", { serviceId: "engine", enabled: true, url }]]),
    );
    const g = globalThis as typeof globalThis & { __omxHttpClient?: HttpClient };
    const capturedClient = () => {
      if (!g.__omxHttpClient) throw new Error("integration did not capture its HTTP client");
      return g.__omxHttpClient;
    };
    write(
      "manifest.json",
      JSON.stringify({
        ...MANIFEST,
        requires: [{ service: "engine", optional: true }],
        backend: { entry: "dist/backend/index.mjs" },
      }),
    );
    write(
      "dist/backend/index.mjs",
      "export function setup(ctx) { globalThis.__omxHttpClient = ctx.http; }",
    );
    resolveInstalled([
      { integrationId: "delta", extensionId: "weather-package", files: recordedFiles() },
    ]);
    try {
      await start();
      expect(getIntegration("delta")).toMatchObject({ enabled: true, loadState: "loaded" });
      const previous = capturedClient();
      await expect(previous.get(url)).resolves.toEqual({});
      await reloadIntegrations();
      await expect(previous.get(url)).rejects.toMatchObject({ code: "HTTP_DESTINATION_REFUSED" });
      const current = capturedClient();
      await expect(current.get(url)).resolves.toEqual({});
      await shutdownIntegrations();
      await expect(current.get(url)).rejects.toMatchObject({ code: "HTTP_DESTINATION_REFUSED" });
      resolveInstalled([
        { integrationId: "delta", extensionId: "another-package", files: recordedFiles() },
      ]);
      await start();
      await expect(capturedClient().get(url)).rejects.toMatchObject({
        name: "HttpDestinationError",
        reason: "policy",
      });
    } finally {
      delete g.__omxHttpClient;
      registryMock.mockImplementation(() => {
        throw new Error("service registry unavailable (test mock)");
      });
      requiresMock.mockReturnValue(new Map());
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it.each([
    ["no resolver", () => setInstalledIntegrationResolver(null)],
    ["a resolver that trusts the checkout", () => resolveInstalled(null)],
  ])("scans the directory as it is (%s)", async (_label, setup) => {
    setup();
    // Files nothing recorded are read as they are.
    write("strings/fr.json", JSON.stringify({ title: "Delta (fr)" }));
    const app = await start();

    const delta = getIntegration("delta");
    expect(delta).toMatchObject({ isBuiltIn: false });
    expect(Object.keys(delta?.strings ?? {}).sort()).toEqual(["de", "en", "fr"]);
    expect(delta?.config.greeting).toBe("from-config-json");
    const preview = await app.inject({ method: "GET", url: "/api/integrations/delta/preview" });
    expect(preview.statusCode).toBe(200);
    expect(preview.body).toBe(PREVIEW);
  });

  it("forgets the recorded file set of a digest a reload superseded", async () => {
    setInstalledIntegrationResolver(null);
    write("assets/a.svg", "<svg/>");
    await start();
    const superseded = getIntegration("delta")?.files?.digest ?? "";
    expect(describedFile(directory, superseded, "assets/a.svg")).toBeDefined();
    integrationFileCache.add(directory, superseded, "assets/a.svg", Buffer.from("<svg/>"), "x");

    write("assets/a.svg", "<svg>v2</svg>");
    await reloadIntegrations();

    const current = getIntegration("delta")?.files?.digest ?? "";
    expect(current).not.toBe(superseded);
    expect(describedFile(directory, superseded, "assets/a.svg")).toBeUndefined();
    expect(describedFile(directory, current, "assets/a.svg")).toBeDefined();
    expect(integrationFileCache.get(directory, superseded, "assets/a.svg")).toBeUndefined();
  });

  it("prunes the staged generation's file set when a reload rolls back", async () => {
    setInstalledIntegrationResolver(null);
    const g = globalThis as Record<string, unknown>;
    const builtInRoot = `${root}-built-in`;
    mkdirSync(join(builtInRoot, "fragile"), { recursive: true });
    writeFileSync(
      join(builtInRoot, "fragile", "manifest.json"),
      JSON.stringify({
        id: "fragile",
        version: "1.0.0",
        license: "MIT",
        domains: ["knowledge"],
        quality: "built-in",
      }),
    );
    writeFileSync(
      join(builtInRoot, "fragile", "index.js"),
      'export function setup() { if (globalThis.__omxRollbackFragile) throw new Error("fragile setup"); }\n',
    );
    write("assets/a.svg", "<svg/>");
    try {
      await initIntegrations(makeApp(), [
        { directory: root, isBuiltIn: false },
        { directory: builtInRoot, isBuiltIn: true },
      ]);
      const committed = getIntegration("delta")?.files?.digest ?? "";
      integrationFileCache.add(directory, committed, "assets/a.svg", Buffer.from("<svg/>"), "x");
      write("assets/a.svg", "<svg>v2</svg>");
      const staged = createHash("sha256")
        .update(`assets/a.svg\0${createHash("sha256").update("<svg>v2</svg>").digest("hex")}\n`)
        .digest("hex");
      g.__omxRollbackFragile = true;

      await expect(reloadIntegrations()).rejects.toThrow("fragile setup");

      expect(getIntegration("delta")?.files?.digest).toBe(committed);
      expect(describedFile(directory, committed, "assets/a.svg")).toBeDefined();
      expect(describedFile(directory, staged, "assets/a.svg")).toBeUndefined();
      expect(integrationFileCache.get(directory, committed, "assets/a.svg")).toBeDefined();
    } finally {
      delete g.__omxRollbackFragile;
      rmSync(builtInRoot, { recursive: true, force: true });
    }
  });
});

describe("installed integrations with a records resolver", () => {
  beforeEach(() => {
    vi.spyOn(processLogger, "warn").mockImplementation(() => {});
  });

  it("loads an intact installation and reads its recorded files", async () => {
    const resolver = resolveInstalled([{ integrationId: "delta", files: recordedFiles() }]);
    const app = await start();

    const delta = getIntegration("delta");
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(delta?.directory).toBe(directory);
    expect(Object.keys(delta?.strings ?? {}).sort()).toEqual(["de", "en"]);
    expect(delta?.config.greeting).toBe("from-config-json");
    const preview = await app.inject({ method: "GET", url: "/api/integrations/delta/preview" });
    expect(preview.statusCode).toBe(200);
    expect(preview.body).toBe(PREVIEW);
  });

  it("does not infer standalone ownership when the extension projection is missing", async () => {
    const gate = vi.fn(async () => false);
    setInstalledIntegrationResolver(
      async () => [
        { integrationId: "delta", extensionId: "weather-package", files: recordedFiles() },
      ],
      gate,
    );
    await start();
    expect(gate).toHaveBeenCalledWith("weather-package", "delta");
    expect(getIntegration("delta")?.loadState).toBe("failed");
  });
  it("does not load a directory without a matching installation", async () => {
    resolveInstalled([]);
    await start();
    expect(getIntegration("delta")).toBeUndefined();
  });

  it("loads none of them when the installed list is unavailable", async () => {
    setInstalledIntegrationResolver(async () => {
      throw new Error("records unavailable");
    });
    await start();
    expect(getIntegration("delta")).toBeUndefined();
  });

  it("skips an integration whose manifest changed since the agent installed it", async () => {
    const files = recordedFiles();
    write("manifest.json", JSON.stringify({ ...MANIFEST, version: "6.6.6" }));
    resolveInstalled([{ integrationId: "delta", files }]);

    await start();

    expect(getIntegration("delta")).toBeUndefined();
  });

  it("ignores strings, preview and config files that changed or were never installed", async () => {
    const files = recordedFiles().filter((file) => file.path !== "config.json");
    write("strings/de.json", JSON.stringify({ title: "tampered" }));
    write("strings/fr.json", JSON.stringify({ title: "unlisted" }));
    write("preview.svg", '<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>');
    resolveInstalled([{ integrationId: "delta", files }]);

    const app = await start();

    const delta = getIntegration("delta");
    expect(Object.keys(delta?.strings ?? {})).toEqual(["en"]);
    expect(delta?.config.greeting).toBe("from-default");
    const preview = await app.inject({ method: "GET", url: "/api/integrations/delta/preview" });
    expect(preview.statusCode).toBe(404);
    expect(processLogger.warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("strings/de.json in"),
    );
    expect(processLogger.warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("strings/fr.json in"),
    );
  });

  it("imports the backend entry the agent installed", async () => {
    vi.stubEnv("OPENMAPX_INTEGRATION_CODE_CACHE_DIR", `${root}-code-cache`);
    const g = globalThis as Record<string, unknown>;
    write(
      "manifest.json",
      JSON.stringify({ ...MANIFEST, backend: { entry: "dist/backend/index.mjs" } }),
    );
    write(
      "dist/backend/index.mjs",
      [
        "// imports the backend entry the agent installed",
        "export function setup(ctx) { globalThis.__omxInstalledEntry = ctx.config.greeting; }",
      ].join("\n"),
    );
    resolveInstalled([{ integrationId: "delta", files: recordedFiles() }]);

    try {
      await start();

      expect(getIntegration("delta")).toMatchObject({ enabled: true, loadState: "loaded" });
      expect(g.__omxInstalledEntry).toBe("from-config-json");
    } finally {
      delete g.__omxInstalledEntry;
      vi.unstubAllEnvs();
      rmSync(`${root}-code-cache`, { recursive: true, force: true });
    }
  });

  it("does not import a backend entry that changed since the agent installed it", async () => {
    vi.stubEnv("OPENMAPX_INTEGRATION_CODE_CACHE_DIR", `${root}-code-cache`);
    const g = globalThis as Record<string, unknown>;
    const bundle = (marker: string) =>
      [
        "// does not import a backend entry that changed since the agent installed it",
        `globalThis.__omxChangedEntry = ${JSON.stringify(marker)};`,
        "export function setup() {}",
      ].join("\n");
    write(
      "manifest.json",
      JSON.stringify({ ...MANIFEST, backend: { entry: "dist/backend/index.mjs" } }),
    );
    write("dist/backend/index.mjs", bundle("installed"));
    const files = recordedFiles();
    write("dist/backend/index.mjs", bundle("rewritten"));
    resolveInstalled([{ integrationId: "delta", files }]);

    try {
      await start();

      expect(getIntegration("delta")).toMatchObject({
        enabled: false,
        loadState: "failed",
        loadError: {
          phase: "import",
          message: "backend entry is missing or changed since installation",
        },
      });
      expect(g.__omxChangedEntry).toBeUndefined();
    } finally {
      delete g.__omxChangedEntry;
      vi.unstubAllEnvs();
      rmSync(`${root}-code-cache`, { recursive: true, force: true });
    }
  });

  it("reads the installation list again on every reload", async () => {
    const resolver = resolveInstalled([{ integrationId: "delta", files: recordedFiles() }]);
    await start();
    expect(getIntegration("delta")).toBeDefined();

    resolver.mockResolvedValue([]);
    await reloadIntegrations();

    expect(resolver).toHaveBeenCalledTimes(2);
    expect(getIntegration("delta")).toBeUndefined();
  });
});

describe("installed integrations from the operations agent's records", () => {
  const UPLOAD = { kind: "upload", sha256: "c".repeat(64) };
  let infraDir: string;
  let recordsDir: string;
  const previousUrl = process.env.OPENMAPX_APPLIED_SERVICES;

  function installation(files: Array<{ path: string; sha256: string }>) {
    return { extensionId: null, status: "ok", reason: null, source: UPLOAD, files };
  }

  function writeRecord(integrationId: string, record: Record<string, unknown>) {
    const path = join(recordsDir, `${integrationId}.json`);
    writeFileSync(path, JSON.stringify({ version: 1, integrationId, pending: null, ...record }), {
      mode: 0o600,
    });
    chmodSync(path, 0o600);
  }

  function recordInstalled(integrationId = "delta") {
    writeRecord(integrationId, installation(recordedFiles()));
  }

  beforeEach(() => {
    vi.spyOn(processLogger, "warn").mockImplementation(() => {});
    vi.spyOn(processLogger, "error").mockImplementation(() => {});
    infraDir = mkdtempSync(join(tmpdir(), "omx-installed-records-"));
    recordsDir = join(infraDir, "state", "host", "integrations");
    mkdirSync(recordsDir, { recursive: true, mode: 0o700 });
    chmodSync(recordsDir, 0o700);
    // A cold start: no operations agent is configured or reachable.
    delete process.env.OPENMAPX_APPLIED_SERVICES;
    setInstalledIntegrationResolver(() =>
      readLoadableIntegrations({ kind: "records", directory: recordsDir }),
    );
  });

  afterEach(() => {
    rmSync(infraDir, { recursive: true, force: true });
    if (previousUrl === undefined) delete process.env.OPENMAPX_APPLIED_SERVICES;
    else process.env.OPENMAPX_APPLIED_SERVICES = previousUrl;
  });

  it("loads a recorded integration on a cold start without an operations agent", async () => {
    recordInstalled();
    const app = await start();

    expect(getIntegration("delta")).toMatchObject({ isBuiltIn: false, loadState: "loaded" });
    const preview = await app.inject({ method: "GET", url: "/api/integrations/delta/preview" });
    expect(preview.statusCode).toBe(200);
  });

  it("does not load a directory without a record", async () => {
    await start();
    expect(getIntegration("delta")).toBeUndefined();
  });

  it("loads nothing when the records are missing", async () => {
    recordInstalled();
    rmSync(recordsDir, { recursive: true });
    await start();
    expect(getIntegration("delta")).toBeUndefined();
  });

  it("does not load an integration whose manifest was tampered with, and ignores tampered files", async () => {
    write("strings/fr.json", JSON.stringify({ title: "Delta (fr)" }));
    recordInstalled();
    write("strings/de.json", JSON.stringify({ title: "tampered" }));
    write("strings/it.json", JSON.stringify({ title: "unrecorded" }));
    await start();
    expect(Object.keys(getIntegration("delta")?.strings ?? {}).sort()).toEqual(["en", "fr"]);

    write("manifest.json", JSON.stringify({ ...MANIFEST, version: "6.6.6" }));
    await reloadIntegrations();
    expect(getIntegration("delta")).toBeUndefined();
  });

  it("stops loading an integration once its record is removed or marked for reinstallation", async () => {
    recordInstalled();
    await start();
    expect(getIntegration("delta")).toBeDefined();

    writeRecord("delta", {
      ...installation([]),
      status: "needs_reinstall",
      reason: "Its manifest.json no longer matches what the host installed.",
      source: null,
    });
    await reloadIntegrations();
    expect(getIntegration("delta")).toBeUndefined();

    recordInstalled();
    await reloadIntegrations();
    expect(getIntegration("delta")).toBeDefined();
    rmSync(join(recordsDir, "delta.json"));
    await reloadIntegrations();
    expect(getIntegration("delta")).toBeUndefined();
  });

  it("does not load new files a prepared transaction swapped in, and loads a published one", async () => {
    const previous = recordedFiles();
    write("manifest.json", JSON.stringify({ ...MANIFEST, version: "2.0.0" }));
    const next = recordedFiles();
    const pending = (phase: "prepared" | "published") => ({
      transactionId: `itx1_${"a".repeat(24)}`,
      phase,
      replaced: true,
      previous: installation(previous),
      next: installation(next),
    });
    writeRecord("delta", { ...installation(previous), pending: pending("prepared") });
    await start();
    expect(getIntegration("delta")).toBeUndefined();

    writeRecord("delta", { ...installation(next), pending: pending("published") });
    await reloadIntegrations();
    expect(getIntegration("delta")).toMatchObject({ loadState: "loaded" });
    expect(getIntegration("delta")?.manifest.version).toBe("2.0.0");
  });
});
