import type { ReleaseUpdateRecord } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";

// First complete fresh-install baseline with explicit source denials. Release
// manifests and backup receipts use the journal's millisecond timestamp.
// The update ordering floor cannot protect restores or older binaries.
export const PROVIDER_POLICY_BASELINE = 1797885780452;

export function providerBaselineRefusal(
  ...heads: (number | null | undefined)[]
): services.ReleaseRefusal | null {
  return heads.some(
    (when) => when == null || !Number.isSafeInteger(when) || when < PROVIDER_POLICY_BASELINE,
  )
    ? {
        code: "schema_older",
        message:
          "Cannot verify the provider policy baseline. Keep services stopped. Use a compatible release and backup, or install fresh in a separate directory. Pre-beta data cannot be upgraded in place.",
      }
    : null;
}

/** Use the same decision for host apply, update check and the Admin preview. */
export function updateRefusal(input: Parameters<typeof services.releaseRefusal>[0]) {
  const { current, candidate, fingerprint } = input;
  return (
    providerBaselineRefusal(
      current.manifest.databaseMigrationHead.when,
      candidate.manifest.databaseMigrationHead.when,
      ...(fingerprint ? [fingerprint.newestMigrationAt] : []),
    ) ?? services.releaseRefusal(input)
  );
}

export function requireProviderBaseline(...heads: (number | null | undefined)[]): void {
  const refusal = providerBaselineRefusal(...heads);
  if (refusal) throw Error(refusal.message);
}

/** Check the original release before restoring its pointer or restarting any container. */
export function requireRecoveryGeneration(infraDir: string, update: ReleaseUpdateRecord): void {
  const release = services.readGenerationRelease(infraDir, update.from.revisionId);
  if (!release || `sha256:${release.manifestDigest}` !== update.from.manifestDigest)
    throw Error(
      "Cannot verify the original release. Keep services stopped and recover with a compatible build.",
    );
  requireProviderBaseline(release.manifest.databaseMigrationHead.when);
}
