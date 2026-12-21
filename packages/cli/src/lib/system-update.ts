/**
 * `update check` checks the configured release channel from the host, without
 * the API; `update apply` (see `host-update-apply.ts`) applies what it found.
 * `system converge` converges the containers on the host (see `host-converge.ts`).
 */
import { services } from "@openmapx/core/server";
import { openUpdateRefusal } from "./open-update-guard";
import { updateRefusal } from "./provider-baseline";
import { checkRelease, type ReleaseDockerRunner } from "./release";
import { cliComposeRunner } from "./rollback";

export interface UpdateCheckOptions {
  infraDir: string;
  /** Docker as the release check runs it; the host's by default. */
  docker?: ReleaseDockerRunner;
  /** The database's migration fingerprint; read once through Docker Compose by default. */
  readFingerprint?: () => Promise<services.DatabaseFingerprint>;
  /** Where information for the operator goes; standard output by default. */
  print?: (line: string) => void;
}

const EXTENSIONS_REPORTED =
  "`openmapx update apply` reports extension compatibility before it starts.";

/**
 * Checks the configured release channel from the host, as `compose release
 * --check` does, so it needs neither the API nor a session: it caches the
 * manifest and records the check, which the Updates page and `update apply`
 * read. It compares the release with the running one under the guards the
 * Updates page shows: ordering and upgrade floor, then the database schema
 * when PostgreSQL answers. The update enforces them again. Pins and running
 * services stay as they are.
 */
export async function runUpdateCheck(options: UpdateCheckOptions): Promise<{
  releaseId: string;
  manifestDigest: string;
  refusal: services.ReleaseRefusal | null;
}> {
  const print = options.print ?? ((line: string) => console.log(line));
  const { infraDir } = options;
  const checked = await checkRelease({ infraDir, docker: options.docker });
  const candidate = { manifest: checked.manifest, manifestDigest: checked.manifestDigest };
  const outcome = (refusal: services.ReleaseRefusal | null) => ({
    releaseId: checked.releaseId,
    manifestDigest: checked.manifestDigest,
    refusal,
  });
  print(`Checked release: ${checked.releaseId}`);
  print(`Manifest digest: ${checked.manifestDigest}`);
  // The new generation may already be current after an interrupted apply.
  // Never advise that nothing remains to do before checking its update record.
  const recovery = openUpdateRefusal(infraDir, "update apply");
  if (recovery) {
    print(recovery);
    return outcome(null);
  }
  const applied = services.readAppliedRelease(infraDir);
  if (!applied) {
    print(
      "The configuration pins no release. Finish the initial installation before using update apply.",
    );
    return outcome(null);
  }
  print(`Running release: ${applied.manifest.release}`);
  if (services.releaseRelation(applied, candidate) === "same") {
    print("This release is already running.");
    return outcome(null);
  }
  const refused = (refusal: services.ReleaseRefusal) => {
    print(`This release cannot be applied: ${refusal.message}`);
    return outcome(refusal);
  };
  // As the update's own guard: the ordering first, then the database's schema.
  const ordering = updateRefusal({ current: applied, candidate, fingerprint: null });
  if (ordering) return refused(ordering);
  let fingerprint: services.DatabaseFingerprint | null;
  try {
    fingerprint = await (
      options.readFingerprint ??
      (() => services.readDatabaseFingerprint(infraDir, { run: cliComposeRunner(), retryForMs: 0 }))
    )();
  } catch {
    fingerprint = null;
  }
  if (fingerprint) {
    const schema = updateRefusal({ current: applied, candidate, fingerprint });
    if (schema) return refused(schema);
    print("This check found no reason to refuse it.");
  } else
    print(
      "The database could not be read, so this check did not compare its schema with this release. The update compares it and refuses the release while PostgreSQL does not answer.",
    );
  print("The update repeats these checks before making changes.");
  print(EXTENSIONS_REPORTED);
  print(
    `Apply it: openmapx update apply --release-id ${checked.releaseId} --digest ${checked.manifestDigest}`,
  );
  return outcome(null);
}
