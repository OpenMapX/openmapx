import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIGURATION_RELEASE_IMAGE_NAMES } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseProvenance } from "../../../packages/core/src/services/__fixtures__/release-provenance";
import {
  INSTALLED_COMPONENT_FIXTURE,
  sortedRequirements,
} from "../../../packages/core/src/services/__tests__/__fixtures__/installed-component-requirements";
import { writeRecordedRepository } from "../../../packages/core/src/services/__tests__/__fixtures__/recorded-repository";
import { inspectConfigurationReleaseDownloads } from "./configuration-release-downloads";
import {
  inspectReleaseExtensionCompatibility,
  installedComponentRequirements,
} from "./configuration-release-preflight";

const readCheckedConfigurationRelease = (
  infraDir: string,
  input: { releaseId: string; manifestDigest: string },
) =>
  services.readCheckedConfigurationRelease(
    infraDir,
    input,
    services.readAppliedReleaseSelection(infraDir),
  );
let root: string, directory: string, raw: string, manifestDigest: string;
const releaseId = "checked-release-01";
beforeEach(() => {
  vi.stubEnv("OPENMAPX_RELEASE", "main");
  vi.stubEnv("OPENMAPX_RELEASE_MANIFEST_REPOSITORY", "ghcr.io/openmapx/release-manifest");
  root = mkdtempSync(join(tmpdir(), "openmapx-configuration-release-"));
  directory = services.releaseCacheDirectory(root);
  raw = services.canonicalReleaseManifest(
    services.parseReleaseManifest(
      JSON.stringify({
        schemaVersion: 1,
        release: releaseId,
        images: Object.fromEntries(
          services.RELEASE_IMAGE_NAMES.map((name) => [
            name,
            `ghcr.io/openmapx/${name}@sha256:${"a".repeat(64)}`,
          ]),
        ),
        ...releaseProvenance(),
      }),
    ),
  );
  manifestDigest = createHash("sha256").update(raw).digest("hex");
  services.cacheReleaseManifest(root, services.parseReleaseManifest(raw), { ociDigest: null });
});
const cached = (digest = manifestDigest) => join(directory, `${digest}.json`);
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});
it("loads only the exact checked canonical manifest and derives the finite pinned map", () => {
  const release = readCheckedConfigurationRelease(root, { releaseId, manifestDigest });
  expect(release).toMatchObject({
    releaseId,
    manifestDigest,
    serviceImages: {
      api: `ghcr.io/openmapx/api@sha256:${"a".repeat(64)}`,
      web: `ghcr.io/openmapx/web@sha256:${"a".repeat(64)}`,
      "ops-agent": `ghcr.io/openmapx/ops-agent@sha256:${"a".repeat(64)}`,
      "data-manager": `ghcr.io/openmapx/data-manager@sha256:${"a".repeat(64)}`,
      "transitous-runner": `ghcr.io/openmapx/transitous-runner@sha256:${"a".repeat(64)}`,
    },
  });
  expect(Object.isFrozen(release)).toBe(true);
});
it.each(["../outside", "/absolute", "checked/child"])(
  "rejects non-identity input %s",
  (invalid) => {
    expect(() =>
      readCheckedConfigurationRelease(root, { releaseId: invalid, manifestDigest }),
    ).toThrow();
  },
);
it("rejects digest drift and noncanonical cached bytes", () => {
  expect(() =>
    readCheckedConfigurationRelease(root, { releaseId, manifestDigest: "0".repeat(64) }),
  ).toThrow();
  writeFileSync(cached(), `${raw}\n`);
  expect(() => readCheckedConfigurationRelease(root, { releaseId, manifestDigest })).toThrow();
});
it.each(["symlink", "hardlink"])("rejects a %s cached manifest", (kind) => {
  const path = cached(),
    original = join(root, "original.json");
  writeFileSync(original, raw, { mode: 0o600 });
  rmSync(path);
  if (kind === "symlink") symlinkSync(original, path);
  else linkSync(original, path);
  expect(() => readCheckedConfigurationRelease(root, { releaseId, manifestDigest })).toThrow();
});
it.each(["foreign", "tag", "oversized", "local"])("rejects ineligible checked data: %s", (kind) => {
  const manifest = JSON.parse(raw);
  if (kind === "foreign") manifest.images.api = `ghcr.io/foreign/api@sha256:${"a".repeat(64)}`;
  if (kind === "tag") manifest.images.api = "ghcr.io/openmapx/api:latest";
  if (kind === "local") vi.stubEnv("OPENMAPX_RELEASE", "local");
  if (kind === "oversized")
    manifest.producer = {
      repository: `${"x".repeat(32768)}/repository`,
      workflowPath: ".github/workflows/ci.yml",
      sourceRevision: "c".repeat(40),
      runId: 1,
      runAttempt: 1,
      event: "push",
    };
  const modified = services.canonicalReleaseManifest(manifest);
  const digest = createHash("sha256").update(modified).digest("hex");
  writeFileSync(cached(digest), modified, { mode: 0o600 });
  expect(() =>
    readCheckedConfigurationRelease(root, { releaseId, manifestDigest: digest }),
  ).toThrow();
});
it.each(["single", "indexed"])(
  "preflights declared OCI bytes and platform without pulling images: %s",
  async (kind) => {
    expect(CONFIGURATION_RELEASE_IMAGE_NAMES).toEqual(services.RELEASE_IMAGE_NAMES);
    const release = readCheckedConfigurationRelease(root, { releaseId, manifestDigest });
    const execFile = vi.fn(async (_file: string, args: readonly string[]) => {
      let stdout: string;
      if (args[0] === "info") stdout = "linux/x86_64";
      else if (args[0] === "manifest" && args[1] === "inspect") {
        const reference = args[2];
        assert.isDefined(reference);
        stdout = JSON.stringify(
          kind === "indexed" && reference.endsWith(`@sha256:${"a".repeat(64)}`)
            ? {
                schemaVersion: 2,
                manifests: [
                  {
                    digest: `sha256:${"b".repeat(64)}`,
                    size: 512,
                    platform: { os: "linux", architecture: "amd64" },
                  },
                ],
              }
            : {
                schemaVersion: 2,
                config: { size: 256, digest: `sha256:${"c".repeat(64)}` },
                layers: [{ size: 1024, digest: `sha256:${"d".repeat(64)}` }],
              },
        );
      } else throw Error("Unexpected Docker mutation during preflight");
      return { stdout, stderr: "" };
    });
    const result = await inspectConfigurationReleaseDownloads({
      release,
      execFile,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ version: 1, platform: "linux/amd64", declaredBytes: 5 * 1280 });
    expect(result.images).toHaveLength(5);
    expect(result.images[0]).toMatchObject({
      image: "api",
      reference: release.manifest.images.api,
      platformManifestDigest: `sha256:${(kind === "indexed" ? "b" : "a").repeat(64)}`,
      configDigest: `sha256:${"c".repeat(64)}`,
    });
    expect(
      execFile.mock.calls.every(
        ([file, args]) => file === "docker" && ["info", "manifest"].includes(String(args[0])),
      ),
    ).toBe(true);
  },
);

const platformManifest = JSON.stringify({
  schemaVersion: 2,
  config: { size: 256, digest: `sha256:${"c".repeat(64)}` },
  layers: [{ size: 1024, digest: `sha256:${"d".repeat(64)}` }],
});
const platformIndex = (architecture = "amd64") =>
  JSON.stringify({
    schemaVersion: 2,
    manifests: [
      {
        digest: `sha256:${"b".repeat(64)}`,
        size: 512,
        platform: { os: "linux", architecture },
      },
    ],
  });
const flushMetadata = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Control only the external Docker boundary; the preflight and lock stay real.
 * Deliberately ignore abort until released, as process-group cleanup may do. */
function heldMetadata() {
  type Exec = Parameters<typeof inspectConfigurationReleaseDownloads>[0]["execFile"];
  const calls: Array<{
    reference: string;
    signal: AbortSignal;
    resolve: (body: string) => void;
  }> = [];
  let draining = false;
  let active = 0;
  let peak = 0;
  const execFile = vi.fn<Exec>(async (file, args, options) => {
    expect(file).toBe("docker");
    expect(options).toMatchObject({ timeout: 15000, maxBuffer: 1024 * 1024 });
    if (args[0] === "info") {
      expect(args).toEqual(["info", "--format", "{{.OSType}}/{{.Architecture}}"]);
      return { stdout: "linux/amd64", stderr: "" };
    }
    expect(args.slice(0, 2)).toEqual(["manifest", "inspect"]);
    if (draining) return { stdout: platformManifest, stderr: "" };
    const pending = Promise.withResolvers<string>();
    const [, , reference] = args;
    assert.isDefined(reference);
    calls.push({ reference, signal: options.signal, resolve: pending.resolve });
    peak = Math.max(peak, ++active);
    try {
      return { stdout: await pending.promise, stderr: "" };
    } finally {
      active--;
    }
  });
  return {
    execFile,
    calls,
    peak: () => peak,
    drain() {
      draining = true;
      for (const call of calls) call.resolve(platformManifest);
    },
  };
}

it("inspects all five images concurrently and retains release order under reversed completion", async () => {
  const release = readCheckedConfigurationRelease(root, { releaseId, manifestDigest });
  const held = heldMetadata();
  const controller = new AbortController();
  const result = inspectConfigurationReleaseDownloads({
    release,
    execFile: held.execFile,
    signal: controller.signal,
  });
  // Install the rejection handler before an assertion can fail and start cleanup.
  const settled = result.catch(() => undefined);
  try {
    await vi.waitFor(() => expect(held.calls).toHaveLength(5), { timeout: 2000, interval: 5 });
    expect(held.calls.map((call) => call.reference)).toEqual(
      Object.values(release.manifest.images),
    );
    for (const call of [...held.calls].reverse()) call.resolve(platformIndex());
    await vi.waitFor(() => expect(held.calls).toHaveLength(10), { timeout: 2000, interval: 5 });
    for (const call of held.calls.slice(5).reverse()) call.resolve(platformManifest);
    expect(await result).toMatchObject({
      platform: "linux/amd64",
      declaredBytes: 6400,
      images: [
        { image: "api" },
        { image: "web" },
        { image: "data-manager" },
        { image: "ops-agent" },
        { image: "transitous-runner" },
      ],
    });
    expect(held.peak()).toBe(5);
    expect(
      held.calls
        .slice(5)
        .map((call) => call.reference)
        .sort(),
    ).toEqual(
      Object.values(release.manifest.images)
        .map((reference) =>
          reference.replace(`sha256:${"a".repeat(64)}`, `sha256:${"b".repeat(64)}`),
        )
        .sort(),
    );
  } finally {
    controller.abort();
    held.drain();
    await settled;
  }
});

it.each(["sibling failure", "caller abort"])(
  "settles only after every metadata child settles after %s",
  async (failure) => {
    const { preflightConfigurationRelease } = await import("./configuration-release-preflight");
    const held = heldMetadata();
    const controller = new AbortController();
    let settled = false;
    const result = preflightConfigurationRelease({
      infraDir: root,
      selection: { releaseId, manifestDigest },
      execFile: held.execFile,
      signal: controller.signal,
    }).then(
      () => {
        settled = true;
        return undefined;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    try {
      await vi.waitFor(() => expect(held.calls).toHaveLength(5), { timeout: 2000, interval: 5 });
      if (failure === "sibling failure") {
        const [first] = held.calls;
        assert.isDefined(first);
        first.resolve(platformIndex("arm64"));
      } else {
        for (const call of [...held.calls]) call.resolve(platformIndex());
        await vi.waitFor(() => expect(held.calls).toHaveLength(10), { timeout: 2000, interval: 5 });
        controller.abort(Error("Caller canceled metadata"));
      }
      await vi.waitFor(() => expect(held.calls.every((call) => call.signal.aborted)).toBe(true), {
        timeout: 2000,
        interval: 5,
      });
      await flushMetadata();
      expect(settled).toBe(false);
      // A late valid index must not launch a platform lookup after sibling failure.
      for (const call of held.calls) call.resolve(platformIndex());
      expect(await result).toEqual(
        Error(
          failure === "sibling failure"
            ? "Release platform is unavailable or ambiguous"
            : "Caller canceled metadata",
        ),
      );
      expect(held.calls).toHaveLength(failure === "sibling failure" ? 5 : 10);
    } finally {
      controller.abort();
      held.drain();
      await result;
    }
  },
);

it.each([
  "platform",
  "unavailable-index",
  "ambiguous",
  "oversized-image",
  "oversized-total",
  "malformed",
  "aborted",
  "too-much-output",
])("refuses unsafe download preflight without a pull: %s", async (kind) => {
  const release = readCheckedConfigurationRelease(root, { releaseId, manifestDigest }),
    controller = new AbortController();
  if (kind === "aborted") controller.abort(Error("Synthetic observation canceled"));
  const execFile = vi.fn(async (_file: string, args: readonly string[]) => {
    if (args[0] === "info")
      return { stdout: kind === "platform" ? "windows/amd64" : "linux/amd64", stderr: "" };
    if (args[0] !== "manifest" || args[1] !== "inspect") throw Error("Unexpected mutation");
    let value: unknown = {
      schemaVersion: 2,
      config: { size: 256, digest: `sha256:${"c".repeat(64)}` },
      layers: [
        {
          size:
            kind === "oversized-image"
              ? 8 * 1024 ** 3 + 1
              : kind === "oversized-total"
                ? 7 * 1024 ** 3
                : 1024,
          digest: `sha256:${"d".repeat(64)}`,
        },
      ],
      ...(kind === "too-much-output" ? { annotations: { value: "x".repeat(1024 * 1024) } } : {}),
    };
    if (kind === "malformed") value = { schemaVersion: 2, layers: [] };
    if (kind === "ambiguous" || kind === "unavailable-index")
      value = {
        schemaVersion: 2,
        manifests: Array.from({ length: kind === "ambiguous" ? 2 : 1 }, () => ({
          size: 512,
          digest: `sha256:${"b".repeat(64)}`,
          platform: { os: "linux", architecture: kind === "unavailable-index" ? "arm64" : "amd64" },
        })),
      };
    return { stdout: JSON.stringify(value), stderr: "" };
  });
  await expect(
    inspectConfigurationReleaseDownloads({ release, execFile, signal: controller.signal }),
  ).rejects.toThrow();
  expect(
    execFile.mock.calls.every(([, args]) => ["info", "manifest"].includes(String(args[0]))),
  ).toBe(true);
  if (kind === "aborted") expect(execFile).not.toHaveBeenCalled();
});

// The checked preflight joins the private manifest cache to registry reads;
// this is not a target grant, pull or release runtime acceptance test.
it("freezes the cached manifest with its registry metadata", async () => {
  const { preflightConfigurationRelease } = await import("./configuration-release-preflight");
  const execFile = vi.fn(async (_file: string, args: readonly string[]) => {
    if (args[0] === "info") return { stdout: "linux/amd64", stderr: "" };
    expect(args.slice(0, 2)).toEqual(["manifest", "inspect"]);
    return {
      stdout: JSON.stringify({
        schemaVersion: 2,
        config: { digest: `sha256:${"c".repeat(64)}`, size: 32 },
        layers: [{ digest: `sha256:${"d".repeat(64)}`, size: 64 }],
      }),
      stderr: "",
    };
  });
  expect(
    await preflightConfigurationRelease({
      infraDir: root,
      selection: { releaseId, manifestDigest },
      execFile,
      signal: new AbortController().signal,
    }),
  ).toMatchObject({
    releaseId,
    manifestDigest,
    canonicalManifest: raw,
    imagePrefix: "ghcr.io/openmapx",
    downloads: { declaredBytes: 5 * 96 },
  });
  expect(
    execFile.mock.calls.every(([, args]) => args[0] === "info" || args[0] === "manifest"),
  ).toBe(true);
});

function frozenIo(options: { missing?: boolean } = {}) {
  const calls: string[][] = [];
  const execFile = vi.fn(async (_file: string, args: readonly string[]) => {
    calls.push([...args]);
    if (args[0] === "info") return { stdout: "linux/amd64", stderr: "" };
    if (args[0] === "manifest") {
      if (frozenIo.registryDown) throw Error("registry unavailable");
      return {
        stdout: JSON.stringify({
          schemaVersion: 2,
          config: { digest: `sha256:${"c".repeat(64)}`, size: 32 },
          layers: [{ digest: `sha256:${"d".repeat(64)}`, size: 64 }],
        }),
        stderr: "",
      };
    }
    if (args[0] === "image" && args[1] === "inspect") {
      if (options.missing) throw Error("No such image");
      return {
        stdout: JSON.stringify({
          Id: `sha256:${"e".repeat(64)}`,
          RepoDigests: [args[4]],
          Os: "linux",
          Architecture: "amd64",
        }),
        stderr: "",
      };
    }
    throw Error(`Unexpected Docker call: ${args.join(" ")}`);
  });
  return { execFile, calls };
}
frozenIo.registryDown = false;

it("re-checks a frozen release from local state only, so a registry outage cannot fail it", async () => {
  const { preflightConfigurationRelease, verifyFrozenConfigurationRelease } = await import(
    "./configuration-release-preflight"
  );
  const selection = { releaseId, manifestDigest };
  frozenIo.registryDown = false;
  const frozen = await preflightConfigurationRelease({
    infraDir: root,
    selection,
    execFile: frozenIo().execFile,
    signal: new AbortController().signal,
  });
  frozenIo.registryDown = true;
  const outage = frozenIo();
  await expect(
    preflightConfigurationRelease({
      infraDir: root,
      selection,
      execFile: outage.execFile,
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow("registry unavailable");
  const local = frozenIo();

  expect(
    await verifyFrozenConfigurationRelease({
      selection,
      frozen,
      execFile: local.execFile,
      signal: new AbortController().signal,
    }),
  ).toEqual(frozen);
  expect(local.calls.every((args) => args[0] === "image" && args[1] === "inspect")).toBe(true);
  expect(local.calls).toHaveLength(CONFIGURATION_RELEASE_IMAGE_NAMES.length);
  frozenIo.registryDown = false;
});

it.each(["a missing image", "another configured repository"])(
  "refuses a frozen release when %s",
  async (problem) => {
    const { preflightConfigurationRelease, verifyFrozenConfigurationRelease } = await import(
      "./configuration-release-preflight"
    );
    const selection = { releaseId, manifestDigest };
    const frozen = await preflightConfigurationRelease({
      infraDir: root,
      selection,
      execFile: frozenIo().execFile,
      signal: new AbortController().signal,
    });
    if (problem === "another configured repository")
      vi.stubEnv(
        "OPENMAPX_RELEASE_MANIFEST_REPOSITORY",
        "registry.example.org/fork/release-manifest",
      );

    await expect(
      verifyFrozenConfigurationRelease({
        selection,
        frozen,
        execFile: frozenIo({ missing: problem === "a missing image" }).execFile,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow();
  },
);

describe("installed extensions a checked release cannot run", () => {
  let rootDir: string;
  let candidate: services.ReleaseManifest;
  const named = (compatibility: Record<string, unknown>): services.ReleaseManifest => ({
    ...candidate,
    release: "v1.2.0",
    product: {
      ...candidate.product,
      version: "1.2.0",
      compatibility: { platforms: ["linux/amd64"], ...compatibility },
    } as services.ReleaseManifest["product"],
  });
  const stateDir = () => join(rootDir, "infra", "docker", "state", "ops-agent");
  /** An integration as the agent installs it: its manifest and the record of its bytes. */
  const installIntegration = (
    id: string,
    extensionId: string,
    manifest: Record<string, unknown>,
  ) => {
    const directory = join(stateDir(), "custom-integrations", id);
    mkdirSync(directory, { recursive: true, mode: 0o755 });
    const bytes = Buffer.from(JSON.stringify({ id, ...manifest }));
    writeFileSync(join(directory, "manifest.json"), bytes, { mode: 0o644 });
    const records = services.integrationRecordsDirectory(join(rootDir, "infra", "docker"));
    mkdirSync(records, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(records, `${id}.json`),
      JSON.stringify({
        version: 1,
        integrationId: id,
        extensionId,
        status: "ok",
        reason: null,
        source: {
          kind: "artifact",
          url: `https://example.test/${id}.tar.gz`,
          sha256: "a".repeat(64),
        },
        files: [{ path: "manifest.json", sha256: services.sha256Hex(bytes) }],
        pending: null,
      }),
      { mode: 0o600 },
    );
  };
  const serviceManifest = (id: string, platform: string) => ({
    id,
    name: id,
    version: "1.0.0",
    platform,
    quality: "community",
    container: {
      image: `registry.example.test/${id}`,
      tag: "1",
      digest: `sha256:${"a".repeat(64)}`,
      memory: "256m",
    },
  });

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "openmapx-extension-compatibility-"));
    candidate = services.parseReleaseManifest(raw);
    writeRecordedRepository(rootDir, {
      extensionId: "maps",
      services: [{ id: "tiles", manifest: serviceManifest("tiles", "1.0") }],
    });
    installIntegration("overlay", "maps", {
      platform: "1.0",
      webPlatform: "1.0",
      frontend: { entry: "dist/web/index.mjs" },
    });
    installIntegration("weather", "wx", { platform: "1.0" });
  });
  afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

  it("lists what the candidate cannot run and leaves compatible components out", () => {
    const result = inspectReleaseExtensionCompatibility({
      rootDir,
      manifest: named({ extensionProtocol: "1.0", webExtensionProtocol: "2.0" }),
    });
    expect(result).toEqual({
      protocols: { platform: "1.0", webPlatform: "2.0" },
      incompatible: [
        {
          extensionId: "maps",
          kind: "integration",
          id: "overlay",
          reason: "webPlatform",
          required: "1.0",
        },
      ],
    });
  });

  it("lists recorded services, also those this release already sets aside", () => {
    writeRecordedRepository(rootDir, {
      extensionId: "later",
      services: [{ id: "later-svc", manifest: serviceManifest("later-svc", "2.0") }],
    });
    expect(
      inspectReleaseExtensionCompatibility({
        rootDir,
        manifest: named({ extensionProtocol: "2.0", webExtensionProtocol: "1.0" }),
      })?.incompatible,
    ).toEqual([
      { extensionId: "maps", kind: "service", id: "tiles", reason: "platform", required: "1.0" },
      {
        extensionId: "maps",
        kind: "integration",
        id: "overlay",
        reason: "platform",
        required: "1.0",
      },
      {
        extensionId: "wx",
        kind: "integration",
        id: "weather",
        reason: "platform",
        required: "1.0",
      },
    ]);
  });

  it("derives each service's and integration's requirements as the API's reconciliation does", () => {
    rmSync(rootDir, { recursive: true, force: true });
    rootDir = mkdtempSync(join(tmpdir(), "openmapx-extension-compatibility-"));
    for (const extension of INSTALLED_COMPONENT_FIXTURE.extensions) {
      if (extension.services.length > 0)
        writeRecordedRepository(rootDir, {
          extensionId: extension.id,
          services: extension.services.map(({ id, platform }) => ({
            id,
            manifest: serviceManifest(id, platform),
          })),
        });
      for (const integration of extension.integrations)
        installIntegration(integration.id, extension.id, integration.manifest);
    }
    expect(
      sortedRequirements(
        installedComponentRequirements(rootDir).map(
          ({ extensionId: _, ...requirement }) => requirement,
        ),
      ),
    ).toEqual(sortedRequirements(INSTALLED_COMPONENT_FIXTURE.expected));
  });

  it("answers null for a candidate that publishes no extension protocol", () => {
    expect(inspectReleaseExtensionCompatibility({ rootDir, manifest: candidate })).toBeNull();
  });

  it("skips an integration whose record cannot be read", () => {
    const records = services.integrationRecordsDirectory(join(rootDir, "infra", "docker"));
    writeFileSync(join(records, "overlay.json"), "{", { mode: 0o600 });
    const manifest = named({ extensionProtocol: "1.0", webExtensionProtocol: "2.0" });
    expect(() => inspectReleaseExtensionCompatibility({ rootDir, manifest })).not.toThrow();
    expect(inspectReleaseExtensionCompatibility({ rootDir, manifest })?.incompatible).toEqual([]);
  });

  it("skips an integration whose manifest no longer matches its record", () => {
    writeFileSync(
      join(stateDir(), "custom-integrations", "overlay", "manifest.json"),
      JSON.stringify({ id: "overlay", platform: "1.0", frontend: { entry: "x.mjs" } }),
    );
    expect(
      inspectReleaseExtensionCompatibility({
        rootDir,
        manifest: named({ extensionProtocol: "1.0", webExtensionProtocol: "2.0" }),
      })?.incompatible,
    ).toEqual([]);
  });

  it("requires a web protocol of an integration that ships web code without declaring one", () => {
    installIntegration("legacy", "old", { platform: "1.0", frontend: { entry: "web.mjs" } });
    expect(
      inspectReleaseExtensionCompatibility({
        rootDir,
        manifest: named({ extensionProtocol: "1.0", webExtensionProtocol: "1.0" }),
      })?.incompatible,
    ).toEqual([
      {
        extensionId: "old",
        kind: "integration",
        id: "legacy",
        reason: "webPlatform",
        required: "",
      },
    ]);
  });
});

it("repeats the refusal at prepare", async () => {
  const { preflightConfigurationRelease } = await import("./configuration-release-preflight");
  const current = services.parseReleaseManifest(
    JSON.stringify({
      schemaVersion: 1,
      release: "v1.2.0",
      images: Object.fromEntries(
        services.RELEASE_IMAGE_NAMES.map((name) => [
          name,
          `ghcr.io/openmapx/${name}@sha256:${"b".repeat(64)}`,
        ]),
      ),
      ...releaseProvenance(),
      sourceSequence: 12,
      product: { version: "1.2.0" },
    }),
  );
  await services.commitConfigurationGeneration({
    infraDir: root,
    services: [],
    input: {
      domain: "localhost",
      selectedRoots: [],
      serviceConfigs: [],
      integrationConfigs: [],
      serviceSecrets: [],
    },
    release: current,
  });
  const older = services.parseReleaseManifest(
    JSON.stringify({
      schemaVersion: 1,
      release: "v1.1.0",
      images: Object.fromEntries(
        services.RELEASE_IMAGE_NAMES.map((name) => [
          name,
          `ghcr.io/openmapx/${name}@sha256:${"c".repeat(64)}`,
        ]),
      ),
      ...releaseProvenance(),
      sourceSequence: 11,
      product: { version: "1.1.0" },
    }),
  );
  const olderCached = services.cacheReleaseManifest(root, older, {
    ociDigest: `sha256:${"d".repeat(64)}`,
  });
  const execFile = vi.fn(async () => {
    throw Error("Docker should not be called for an older candidate");
  });
  await expect(
    preflightConfigurationRelease({
      infraDir: root,
      selection: { releaseId: "v1.1.0", manifestDigest: olderCached.manifestDigest },
      execFile,
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({ errorClass: "release_refused" });
  expect(execFile).not.toHaveBeenCalled();
});
