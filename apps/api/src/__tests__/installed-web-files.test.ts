/**
 * An installed extension's browser files from installation to removal: the
 * real packager and installer write the tree, the integration host loads it
 * as the operations agent reports it, and the public metadata and the file
 * route answer for it.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  installIntegration,
  packageIntegration,
  removeIntegration,
} from "@openmapx/integration-framework/installer";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processLogger } from "../process-logger";
import {
  createIntegrationHostTestApp,
  getDisabledExtensionMocks,
} from "./support/integration-host-environment";

// Imported after the environment, whose module mocks they must see.
const {
  getIntegration,
  initIntegrations,
  reloadIntegrations,
  setInstalledIntegrationResolver,
  shutdownIntegrations,
} = await import("../integration-host");
const { integrationFilesRoute } = await import("../routes/integration-files");
const { initSafeMode } = await import("../safe-mode");

const ID = "web-demo";
const IMMUTABLE = "public, max-age=31536000, immutable";
const ICON = '<svg xmlns="http://www.w3.org/2000/svg"/>';
const MESSAGES_EN = '{ "layer": "Demo layer" }';

let root: string;
let runtimeDir: string;
let app: FastifyInstance;

const installedDirectory = () => join(root, "custom_integrations", ID);

/** What the operations agent records for the files of the installed tree. */
function recordedFiles(directory: string): Array<{ path: string; sha256: string }> {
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

/** Packages a source tree of the given version and bundle, then installs the artifact. */
async function install(version: string, bundle: string): Promise<void> {
  const source = join(root, `source-${version}`);
  const write = (path: string, contents: string) => {
    mkdirSync(join(source, path, ".."), { recursive: true });
    writeFileSync(join(source, path), contents);
  };
  write(
    "manifest.json",
    JSON.stringify({
      id: ID,
      name: "Web demo",
      version,
      domains: ["map-overlay"],
      quality: "community",
      platform: "1.0",
      webPlatform: "1.0",
      frontend: { entry: "dist/web/index.mjs", mapLayer: true },
    }),
  );
  write("dist/web/index.mjs", bundle);
  write("assets/icon.svg", ICON);
  write("messages/en.json", MESSAGES_EN);
  write("messages/de.json", '{ "layer": "Demo-Ebene" }');
  const artifact = join(root, `${ID}-${version}.tar.gz`);
  await packageIntegration({ rootDir: root, source, outFile: artifact });
  await installIntegration({ rootDir: root, source: artifact, sourceKind: "artifact" });
}

async function metadataFor(id: string) {
  const response = await app.inject({ url: "/api/integrations" });
  expect(response.statusCode).toBe(200);
  const body = response.json() as {
    integrations: Array<{ id: string; files?: Record<string, unknown> }>;
    safeMode: boolean;
  };
  return { entry: body.integrations.find((integration) => integration.id === id), body };
}

const fileUrl = (digest: string, path: string) => `/api/integration-files/${ID}/${digest}/${path}`;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "omx-installed-web-files-"));
  runtimeDir = join(root, "runtime");
  mkdirSync(runtimeDir);
  initSafeMode({}, runtimeDir);
  vi.spyOn(processLogger, "warn").mockImplementation(() => {});
  // The agent reports what it installed, file by file, as long as it is there.
  setInstalledIntegrationResolver(async () =>
    existsSync(installedDirectory())
      ? [{ integrationId: ID, files: recordedFiles(installedDirectory()) }]
      : [],
  );
  await install("1.0.0", "export default { mapLayer: () => null };");
  app = createIntegrationHostTestApp().register(integrationFilesRoute);
  await initIntegrations(app, [{ directory: join(root, "custom_integrations"), isBuiltIn: false }]);
});

afterEach(async () => {
  setInstalledIntegrationResolver(null);
  getDisabledExtensionMocks().heldBackExtensionIntegrations.mockResolvedValue(new Map());
  await shutdownIntegrations().catch(() => {});
  await app.close();
  initSafeMode({}, runtimeDir);
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("an installed web bundle", () => {
  it("is described in the metadata and served under its digest", async () => {
    expect(getIntegration(ID)).toMatchObject({ enabled: true, loadState: "loaded" });
    expect(getIntegration(ID)?.loadError).toBeUndefined();
    const { entry, body } = await metadataFor(ID);
    expect(body.safeMode).toBe(false);
    expect(entry?.files).toEqual({
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      webEntry: "dist/web/index.mjs",
      messageLocales: ["de", "en"],
    });
    const digest = String(entry?.files?.digest);

    const served: Array<[path: string, type: string, contents: string]> = [
      [
        "dist/web/index.mjs",
        "text/javascript; charset=utf-8",
        "export default { mapLayer: () => null };",
      ],
      ["assets/icon.svg", "image/svg+xml; charset=utf-8", ICON],
      ["messages/en.json", "application/json; charset=utf-8", MESSAGES_EN],
    ];
    for (const [path, type, contents] of served) {
      const response = await app.inject({ url: fileUrl(digest, path) });
      expect.soft(response.statusCode, path).toBe(200);
      expect.soft(response.headers["content-type"], path).toBe(type);
      expect.soft(response.headers["cache-control"], path).toBe(IMMUTABLE);
      expect.soft(response.body, path).toBe(contents);
    }
    for (const path of ["manifest.json", "openmapx-artifact.json", "dist/web/chunk.mjs"]) {
      const response = await app.inject({ url: fileUrl(digest, path) });
      expect.soft(response.statusCode, path).toBe(404);
    }
  });

  it("gets a new digest from an update, and the old digest answers 404", async () => {
    const before = String((await metadataFor(ID)).entry?.files?.digest);

    await install("1.1.0", "export default { mapLayer: () => 'v2' };");
    await reloadIntegrations();

    const after = String((await metadataFor(ID)).entry?.files?.digest);
    expect(after).toMatch(/^[a-f0-9]{64}$/);
    expect(after).not.toBe(before);
    const old = await app.inject({ url: fileUrl(before, "dist/web/index.mjs") });
    expect(old.statusCode).toBe(404);
    const current = await app.inject({ url: fileUrl(after, "dist/web/index.mjs") });
    expect(current.statusCode).toBe(200);
    expect(current.body).toBe("export default { mapLayer: () => 'v2' };");
  });

  it("leaves the metadata and the route once its extension is disabled", async () => {
    const digest = String((await metadataFor(ID)).entry?.files?.digest);

    getDisabledExtensionMocks().heldBackExtensionIntegrations.mockResolvedValue(
      new Map([[ID, null]]),
    );
    await reloadIntegrations();

    expect(getIntegration(ID)).toMatchObject({ enabled: false, loadState: "disabled" });
    expect((await metadataFor(ID)).entry).toBeUndefined();
    const response = await app.inject({ url: fileUrl(digest, "dist/web/index.mjs") });
    expect(response.statusCode).toBe(404);
  });

  it("leaves the metadata and the route once it is uninstalled", async () => {
    const digest = String((await metadataFor(ID)).entry?.files?.digest);

    removeIntegration({ rootDir: root, id: ID });
    await reloadIntegrations();

    expect(getIntegration(ID)).toBeUndefined();
    expect((await metadataFor(ID)).entry).toBeUndefined();
    for (const path of ["dist/web/index.mjs", "messages/en.json"]) {
      const response = await app.inject({ url: fileUrl(digest, path) });
      expect.soft(response.statusCode, path).toBe(404);
    }
  });

  it("is left out in safe mode", async () => {
    const digest = String((await metadataFor(ID)).entry?.files?.digest);

    initSafeMode({ OPENMAPX_SAFE_MODE: "1" }, runtimeDir);
    await reloadIntegrations();

    const { entry, body } = await metadataFor(ID);
    expect(body.safeMode).toBe(true);
    expect(entry).toBeUndefined();
    const response = await app.inject({ url: fileUrl(digest, "dist/web/index.mjs") });
    expect(response.statusCode).toBe(404);
  });
});
