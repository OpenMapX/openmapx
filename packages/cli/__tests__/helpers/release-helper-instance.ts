/** Instances and candidates for release-helper tests: a copy of this checkout's
 * built-in services, so the helper renders real definitions, and candidates
 * built from the version-1 release manifest fixture. */
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ReleaseUpdateRecord } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { PROVIDER_POLICY_BASELINE } from "../../src/lib/provider-baseline";

export const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");
export const GENERATION_FIXTURE = resolve(import.meta.dirname, "..", "fixtures", "generation-v1");
export const ENGINE_HOLDS_FIXTURE = resolve(
  import.meta.dirname,
  "..",
  "fixtures",
  "generation-engine-holds-v1",
);
const RELEASE_MANIFEST_FIXTURE = join(
  REPO_ROOT,
  "packages/core/src/services/__fixtures__/release-manifest-v1.json",
);

export const imageIdOf = (reference: string) =>
  `sha256:${createHash("sha256").update(reference).digest("hex")}`;

/** A new instance directory holding a copy of the built-in services and an owner-only `.env`. */
export function emptyInstance(): string {
  const rootDir = mkdtempSync(join(tmpdir(), "openmapx-release-helper-"));
  cpSync(join(REPO_ROOT, "services"), join(rootDir, "services"), {
    recursive: true,
    // No service definition mounts its own source or tests, most of the files here.
    filter: (source) =>
      !/\/(?:node_modules|dist|dist-temp)(?:\/|$)/.test(source) &&
      !/\/services\/[^/]+\/(?:src|tests|__tests__)$/.test(source),
  });
  writeFileSync(join(rootDir, "pnpm-workspace.yaml"), "packages: []\n");
  const infraDir = join(rootDir, "infra", "docker");
  mkdirSync(infraDir, { recursive: true });
  writeFileSync(join(infraDir, ".env"), "DOMAIN=maps.example.org\n", { mode: 0o600 });
  return rootDir;
}

/** Commits a generation of the default selection (or of `roots`) pinned to `release`, as an installed release would, and returns its id. */
export async function commitGeneration(
  rootDir: string,
  release: coreServices.ReleaseManifest,
  roots: readonly string[] = coreServices.DEFAULT_SELECTED_SERVICE_IDS,
): Promise<string> {
  const authority = await coreServices.captureReleaseServiceAuthority(rootDir);
  const committed = await coreServices.commitConfigurationGeneration({
    infraDir: join(rootDir, "infra", "docker"),
    services: authority.services,
    input: {
      domain: "maps.example.org",
      selectedRoots: [...roots],
      serviceConfigs: [],
      serviceSecrets: [],
    },
    release,
    imageIds: async (references) =>
      Object.fromEntries(
        Object.entries(references).map(([id, reference]) => [id, imageIdOf(reference)]),
      ),
  });
  return committed.revisionId;
}

/** Edits one copied built-in service manifest. */
export function editService(
  rootDir: string,
  serviceId: string,
  edit: (manifest: Record<string, unknown> & { container: Record<string, unknown> }) => void,
): void {
  const path = join(rootDir, "services", serviceId, "service.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  edit(manifest);
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

/** An instance whose current generation holds the fixture's files, as a commit of this release writes them. */
export function instanceFrom(fixture: string): string {
  const rootDir = emptyInstance();
  const infraDir = join(rootDir, "infra", "docker");
  const revisionId = `cfg1_${"F".repeat(43)}`;
  const configuration = join(infraDir, coreServices.CONFIGURATION_DIRECTORY);
  const generation = join(infraDir, coreServices.CONFIGURATION_GENERATIONS, revisionId);
  for (const directory of [
    join(infraDir, "state"),
    join(infraDir, "state", "host"),
    configuration,
    join(infraDir, coreServices.CONFIGURATION_GENERATIONS),
    generation,
  ]) {
    mkdirSync(directory, { recursive: true });
    chmodSync(directory, 0o700);
  }
  for (const name of readdirSync(fixture).filter((entry) => entry !== "SHA256SUMS"))
    writeFileSync(join(generation, name), readFileSync(join(fixture, name)), { mode: 0o600 });
  symlinkSync(`generations/${revisionId}`, join(configuration, "current"));
  writeFileSync(
    coreServices.serviceSelectionPath(infraDir),
    readFileSync(join(fixture, "service-selection.json")),
    { mode: 0o600 },
  );
  return rootDir;
}

/** The fixture manifest as a release with these images and this release id. */
export function releaseWith(
  images: Partial<Record<(typeof coreServices.RELEASE_IMAGE_NAMES)[number], string>> = {},
  release = "v1.0.1",
): coreServices.ReleaseManifest {
  const raw = JSON.parse(readFileSync(RELEASE_MANIFEST_FIXTURE, "utf8"));
  return coreServices.parseReleaseManifest(
    JSON.stringify({
      ...raw,
      databaseMigrationHead: { tag: "0002_candidate", when: PROVIDER_POLICY_BASELINE + 86_400_000 },
      release,
      images: { ...raw.images, ...images },
      product: { ...raw.product, version: release.slice(1) },
    }),
    "ghcr.io/openmapx",
  );
}

/** The `to` of an update to `manifest`. */
export function candidateOf(manifest: coreServices.ReleaseManifest): ReleaseUpdateRecord["to"] {
  const canonical = coreServices.canonicalReleaseManifest(manifest);
  return {
    releaseId: manifest.release,
    manifestDigest: `sha256:${coreServices.releaseManifestDigest(manifest)}`,
    ociDigest: null,
    imagePrefix: "ghcr.io/openmapx",
    manifest: canonical,
    helperImageId: imageIdOf(manifest.images.cli),
  };
}

export function sha256SumsOf(directory: string): string {
  return readdirSync(directory)
    .filter((name) => name !== "SHA256SUMS")
    .sort()
    .map(
      (name) =>
        `${createHash("sha256")
          .update(readFileSync(join(directory, name)))
          .digest("hex")}  ${name}\n`,
    )
    .join("");
}
