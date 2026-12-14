import { basename, dirname, relative, sep } from "node:path";
import z from "zod/v4";
import { AnchoredDirectory, withDirectories } from "../build-artifacts/filesystem";
import { agentStatePaths } from "./agent-state";
import { CONFIGURATION_GENERATIONS } from "./deployment";
import type { RecoveryKitEntry } from "./recovery-kit";
import { MAX_SERVICE_FILE_BYTES, type ReleaseServiceFiles, sha256 } from "./release-service-files";
import type { ResolvedServiceFiles } from "./service-file-store";
import {
  overridableWithoutRelease,
  readOverrideRecords,
  readServiceOverrides,
  type ServiceOverrides,
} from "./service-overrides";
import { TRAEFIK_ROUTES_FILE, TRAEFIK_STATIC_GENERATION_FILE } from "./traefik-files";
import { readWritableCopySeeds } from "./writable-copies";

export const OVERRIDE_INPUTS = "override-inputs.json";
export const SERVICE_OVERRIDES_PATH = "service-overrides.json";
const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 256;
export const RECOVERY_OVERRIDE_LIMITS = { files: MAX_FILES, bytes: MAX_ARCHIVE_BYTES } as const;
// writeFileReplacing creates .<name>.<16 hex>.tmp beside each recovery target.
const MAX_RESTORABLE_NAME_BYTES = 255 - 22;
const digest = z.string().regex(/^[a-f0-9]{64}$/);

const inputsSchema = z.strictObject({
  version: z.literal(1),
  release: z.array(z.strictObject({ serviceId: z.string(), path: z.string(), sha256: digest })),
  overrides: digest,
  proxy: z.strictObject({ static: digest, dynamic: z.record(z.string(), digest) }).nullable(),
  seeds: z.record(z.string(), digest),
});

function fingerprint(overrides: ServiceOverrides): string {
  return sha256(
    Buffer.from(JSON.stringify(overrides.active.map((o) => [o.serviceId, o.path, o.sha256]))),
  );
}

/**
 * Use the release the render used. A backup may run in a different checkout.
 * Include the full set of shipped names so a newly added replacement also
 * invalidates the snapshot. No operator file contents go into this record.
 */
export function serializeOverrideInputs(
  files: ResolvedServiceFiles,
  overrides: ServiceOverrides,
  enabled: ReadonlySet<string>,
): string {
  const { staticConfiguration, dynamic } = files.traefik;
  const inputs: z.infer<typeof inputsSchema> = {
    version: 1,
    release: [...files.set.files.values()].map(({ serviceId, path, sha256 }) => ({
      serviceId,
      path,
      sha256,
    })),
    overrides: fingerprint(overrides),
    proxy:
      enabled.has("traefik") && staticConfiguration
        ? {
            static: sha256(staticConfiguration),
            dynamic: Object.fromEntries([...dynamic].map(([name, bytes]) => [name, sha256(bytes)])),
          }
        : null,
    seeds: Object.fromEntries(
      files.writableCopies
        .filter((o) => enabled.has(o.serviceId))
        .map((o) => [`${o.serviceId}/${o.path}`, o.sha256]),
    ),
  };
  return `${JSON.stringify(inputs)}\n`;
}

const fileSchema = z.strictObject({
  key: z.string().max(1024),
  release: digest.nullable(),
  base: digest.nullable(),
  bytes: z.string().max(2 * MAX_SERVICE_FILE_BYTES),
});
const archiveSchema = z.strictObject({
  version: z.literal(1),
  files: z.array(fileSchema).min(1).max(MAX_FILES),
});

export interface RecoveredOverride {
  key: string;
  release: string | null;
  base: string | null;
  bytes: Buffer;
}

function parseArchive(bytes: Buffer): RecoveredOverride[] {
  if (bytes.length > MAX_ARCHIVE_BYTES) throw new Error("Too many override bytes");
  const parsed = archiveSchema.parse(JSON.parse(bytes.toString("utf8")));
  const seen = new Set<string>();
  return parsed.files.map((file) => {
    const key = file.key;
    const parts = key.split("/");
    if (
      parts.length < 2 ||
      Buffer.byteLength(basename(key)) > MAX_RESTORABLE_NAME_BYTES ||
      parts.some(
        (p) => !p || p === "." || p === ".." || /[\\\p{Cc}]/u.test(p) || Buffer.byteLength(p) > 255,
      ) ||
      seen.has(key) ||
      key === `traefik/config/dynamic/${TRAEFIK_ROUTES_FILE}`
    )
      throw new Error("Invalid service override path");
    seen.add(key);
    const contents = Buffer.from(file.bytes, "base64");
    if (contents.length > MAX_SERVICE_FILE_BYTES || contents.toString("base64") !== file.bytes)
      throw new Error("Invalid service override bytes");
    return { ...file, bytes: contents };
  });
}

export function readRecoveryOverrides(entry: RecoveryKitEntry | undefined): RecoveredOverride[] {
  if (!entry) return [];
  try {
    if (entry.mode === 0o600) return parseArchive(entry.bytes);
  } catch {
    // Never echo a configuration value, even from a malformed archive.
  }
  throw new Error("The recovery kit's service-overrides.json is invalid");
}

/** Only the trusted target release can name an override destination. */
export function checkOverrideRelease(
  overrides: readonly RecoveredOverride[],
  release: ReleaseServiceFiles,
): void {
  for (const { key, release: expected } of overrides) {
    const shipped = release.files.get(key);
    const slash = key.indexOf("/");
    if (
      shipped
        ? shipped.sha256 !== expected
        : expected !== null ||
          !release.files.has("traefik/config/traefik.yml") ||
          !overridableWithoutRelease(key.slice(0, slash), key.slice(slash + 1))
    ) {
      throw new Error(
        "The service overrides do not match the recorded release. Restore with that release's service files.",
      );
    }
  }
}

function verifyProxy(
  infraDir: string,
  root: AnchoredDirectory,
  generation: AnchoredDirectory,
  proxy: z.infer<typeof inputsSchema>["proxy"],
) {
  if (!proxy) return;

  const actual = withDirectories(
    generation,
    [dirname(TRAEFIK_STATIC_GENERATION_FILE)],
    false,
    (dir) => dir.read(basename(TRAEFIK_STATIC_GENERATION_FILE), MAX_SERVICE_FILE_BYTES),
  );
  if (sha256(actual) !== proxy.static) throw new Error("Unmatched static configuration");
  const directory = relative(infraDir, agentStatePaths(infraDir).traefikDynamic).split(sep);
  withDirectories(root, directory, false, (live) => {
    // Traefik also loads nested rules and uppercase extensions. Account for
    // every entry, including the generated file whose contents we omit.
    live.fileIdentity(TRAEFIK_ROUTES_FILE);
    const watched = live.listBounded(4096).filter((name) => name !== TRAEFIK_ROUTES_FILE);
    if (
      watched.length !== Object.keys(proxy.dynamic).length ||
      watched.some(
        (name) =>
          !Object.hasOwn(proxy.dynamic, name) ||
          sha256(live.read(name, MAX_SERVICE_FILE_BYTES)) !== proxy.dynamic[name],
      )
    )
      throw new Error("Unmatched watched configuration");
  });
}

/** Check the just-rendered generation immediately before starting restored services. */
export function checkRestoredOverrideGeneration(infraDir: string, revision: string | null): void {
  try {
    if (revision && checkedOverrides(infraDir, revision)) return;
  } catch {
    // Keep service configuration and file names private.
  }
  throw new Error(
    "Cannot verify the restored service overrides. Check the rendered configuration and proxy rules before resuming.",
  );
}

function checkedOverrides(infraDir: string, revision: string | null): ServiceOverrides | null {
  if (!revision) {
    // Before the first render there is no trustworthy list of eligible files.
    const empty = readServiceOverrides(
      infraDir,
      { files: new Map() },
      undefined,
      RECOVERY_OVERRIDE_LIMITS,
    );
    if (empty.active.length || empty.ignored.length) throw new Error("Unrendered overrides");
    return null;
  }
  const root = new AnchoredDirectory(infraDir);
  try {
    return withDirectories(
      root,
      [...CONFIGURATION_GENERATIONS.split("/"), revision],
      false,
      (generation) => {
        const inputs = inputsSchema.parse(
          JSON.parse(generation.read(OVERRIDE_INPUTS, MAX_ARCHIVE_BYTES).toString("utf8")),
        );
        const overrides = readServiceOverrides(
          infraDir,
          {
            files: new Map(inputs.release.map((f) => [`${f.serviceId}/${f.path}`, f])),
          },
          undefined,
          RECOVERY_OVERRIDE_LIMITS,
        );
        if (fingerprint(overrides) !== inputs.overrides) throw new Error("Unrendered overrides");
        // A changed seed can fail after commit. Never copy a container's writable working file.
        if (Object.keys(inputs.seeds).length) {
          const current = readWritableCopySeeds(infraDir);
          for (const [key, hash] of Object.entries(inputs.seeds))
            if (current[key] !== hash) throw new Error("Pending writable copy");
        }
        verifyProxy(infraDir, root, generation, inputs.proxy);
        return overrides;
      },
    );
  } finally {
    root.close();
  }
}

export function recoveryOverrideEntry(
  infraDir: string,
  revision: string | null,
): RecoveryKitEntry | null {
  try {
    const overrides = checkedOverrides(infraDir, revision);
    if (!overrides?.active.length) return null;
    const records = readOverrideRecords(infraDir);
    const files = overrides.active.map((o) => {
      const key = `${o.serviceId}/${o.path}`;
      const previous = records[key];
      const base = previous?.override === o.sha256 ? previous.base : o.releaseSha256;
      return { key, release: o.releaseSha256, base, bytes: o.bytes.toString("base64") };
    });
    const bytes = Buffer.from(JSON.stringify({ version: 1, files }));
    parseArchive(bytes);
    return { path: SERVICE_OVERRIDES_PATH, mode: 0o600, bytes };
  } catch {
    throw new Error(
      "Cannot back up service overrides. Check file permissions and render the intended configuration before retrying.",
    );
  }
}
