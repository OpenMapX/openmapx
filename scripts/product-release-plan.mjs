import { assert, exactObject, readProductReleaseConfig } from "./product-release-config.mjs";
import { candidateHash, canonicalCandidate, sha256, upgradeHistory } from "./product-upgrades.mjs";
import { verifyCandidateMigrations } from "./released-migrations.mjs";
export const productImageNames = ["api", "web", "data-manager", "cli", "transitous-runner"];
export const digestPattern = /^sha256:[a-f0-9]{64}$/;
export function validInstant(value) {
  if (
    typeof value !== "string" ||
    !/^[1-9]\d{3}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      value,
    ) ||
    !Number.isFinite(Date.parse(value))
  )
    return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10) === value.slice(0, 10);
}

export {
  candidateHash,
  canonicalCandidate,
  compareProductVersions,
  sha256,
  stable,
} from "./product-upgrades.mjs";
export function validateProducerManifest(manifest, repository, run) {
  const namespace = `ghcr.io/${repository.toLowerCase().split("/")[0]}`;
  assert(
    manifest?.schemaVersion === 1 &&
      manifest.release === `${run.head_sha}-${run.id}-${run.run_attempt}`,
    "Producer release identity mismatch",
  );
  const expectedProducer = {
    repository,
    workflowPath: ".github/workflows/ci.yml",
    sourceRevision: run.head_sha,
    runId: run.id,
    runAttempt: run.run_attempt,
    event: run.event,
  };
  assert(
    canonicalCandidate(manifest.producer) === canonicalCandidate(expectedProducer),
    "Producer receipt mismatch",
  );
  assert(
    Object.keys(manifest.images ?? {})
      .sort()
      .join() === [...productImageNames].sort().join(),
    "Incomplete product image manifest",
  );
  for (const name of productImageNames) {
    const prefix = `${namespace}/${name}@`;
    const image = manifest.images[name];
    assert(
      typeof image === "string" &&
        image.startsWith(prefix) &&
        digestPattern.test(image.slice(prefix.length)),
      `Unapproved ${name} image`,
    );
  }
  assert(manifest.buildMetadata?.version === 1, "Missing build metadata");
  // The timestamp form the core release parser accepts: seconds, an optional
  // fraction, Z or a +HH:MM offset, and a date that exists in the calendar.
  const timestamp = (value) => {
    const match =
      typeof value === "string" &&
      /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
        value,
      );
    if (!match) return false;
    const [year, month, day] = match.slice(1).map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    );
  };
  for (const name of productImageNames) {
    const metadata = manifest.buildMetadata.images?.[name];
    assert(
      metadata &&
        /^[a-f0-9]{40}$/.test(metadata.sourceRevision) &&
        /^[a-f0-9]{64}$/.test(metadata.inputHash) &&
        timestamp(metadata.builtAt) &&
        timestamp(metadata.coldRefreshedAt),
      `Missing actual build metadata for ${name}`,
    );
  }
}
export function planProductRelease({
  migrations,
  published,
  configuration,
  notes,
  run,
  jobs,
  producerManifest,
  producerManifestDigest,
  repository,
}) {
  const config = readProductReleaseConfig(JSON.stringify(configuration));
  assert(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository), "Invalid repository");
  assert(
    run?.repository?.full_name === repository &&
      run.path === ".github/workflows/ci.yml" &&
      run.head_branch === "main" &&
      ["push", "schedule"].includes(run.event) &&
      run.status === "completed" &&
      run.conclusion === "success" &&
      /^[a-f0-9]{40}$/.test(run.head_sha) &&
      Number.isSafeInteger(run.id) &&
      run.id > 0 &&
      Number.isSafeInteger(run.run_attempt) &&
      run.run_attempt > 0,
    "Ineligible trusted-main producer run",
  );
  const names = [
    "lint / types / test",
    "Publish coherent release",
    ...productImageNames.map((name) => `Build or reuse and scan ${name}`),
  ];
  for (const name of names)
    assert(
      jobs.some(
        (job) =>
          (job.name === name ||
            job.name.endsWith(` / ${name}`) ||
            job.name.endsWith(` / ${name} (${name.replace("Build or reuse and scan ", "")})`)) &&
          job.status === "completed" &&
          job.conclusion === "success",
      ),
      `Required producer job did not succeed: ${name}`,
    );
  assert(digestPattern.test(producerManifestDigest), "Missing immutable producer OCI digest");
  validateProducerManifest(producerManifest, repository, run);
  assert(
    typeof notes === "string" && notes.trim().length >= 24 && notes.length < 1024 * 1024,
    "Missing release notes",
  );
  const { lockSha256 } = verifyCandidateMigrations(
    migrations?.lock,
    migrations?.journal,
    (tag) => migrations.sql[tag],
    producerManifest.databaseMigrationHead,
    published?.at(-1)?.product,
  );
  const product = {
    migrationCount: migrations.lock.migrations.length,
    migrationLockSha256: lockSha256,
    version: config.version,
    sourceRelease: producerManifest.release,
    sourceRevision: run.head_sha,
    producer: producerManifest.producer,
    notesSha256: sha256(notes),
    compatibility: config.compatibility,
    upgradeOrigins: config.upgradeOrigins,
    upgradeHistory: upgradeHistory(
      published,
      config.version,
      config.upgradeOrigins,
      producerManifest,
    ),
    limitations: config.limitations,
    impacts: [...config.impacts].sort(),
  };
  const manifest = { ...producerManifest, release: `v${config.version}`, product };
  return {
    schemaVersion: 1,
    repository,
    version: `v${config.version}`,
    sourceRevision: run.head_sha,
    producerManifestDigest,
    configurationSha256: sha256(canonicalCandidate(config)),
    notesSha256: sha256(notes),
    manifest,
  };
}
// Published evidence is immutable. New requirements need a new schema and
// validator, leaving this set intact for already published releases.
const readinessChecksV2 = Object.freeze([
  "cleanInstall",
  "authentication",
  "navigation",
  "savedPlaces",
  "providerFailure",
  "credits",
  "serviceHealth",
]);
export const readinessChecks = readinessChecksV2;
function evidenceLink(value) {
  const url = typeof value === "string" && URL.parse(value);
  return url && url.protocol === "https:" && !url.username && !url.password;
}
export function validatePublishedReadiness(readiness, candidate, digest) {
  switch (readiness?.schemaVersion) {
    case 2:
      return validateReadinessV2(readiness, candidate, digest);
    default:
      throw new Error("Unsupported published readiness schema");
  }
}

// Drafts must pass the current validator even after older versions are published.
export const validateReadiness = validateReadinessV2;

function validateReadinessV2(readiness, candidate, digest) {
  exactObject(
    readiness,
    [
      "schemaVersion",
      "candidateHash",
      "candidateManifestDigest",
      "environment",
      "platform",
      "testedAt",
      "upgrades",
      "checks",
      "limitations",
      "immutableReleases",
    ],
    "readiness",
  );
  assert(
    readiness.schemaVersion === 2 &&
      readiness.candidateHash === candidateHash(candidate) &&
      readiness.candidateManifestDigest === digest,
    "Readiness candidate mismatch",
  );
  // A release without upgrade origins is qualified for clean installation only.
  const origins = candidate.manifest.product.upgradeOrigins;
  assert(
    typeof readiness.environment === "string" &&
      readiness.environment.trim().length >= 3 &&
      readiness.platform === "linux/amd64" &&
      validInstant(readiness.testedAt) &&
      Array.isArray(readiness.upgrades) &&
      readiness.upgrades.length === origins.length,
    "Incomplete readiness environment/upgrade evidence",
  );
  const remaining = new Set(origins);
  for (const row of readiness.upgrades) {
    exactObject(
      row,
      [
        "origin",
        "originManifestSha256",
        "candidateHash",
        "candidateManifestDigest",
        "testedAt",
        "passed",
        "evidence",
      ],
      "upgrade evidence",
    );
    const source = candidate.manifest.product.upgradeHistory.find(
      (entry) => entry.version === row.origin,
    );
    assert(
      remaining.delete(row.origin) &&
        source &&
        row.originManifestSha256 === source.manifestSha256 &&
        row.candidateHash === readiness.candidateHash &&
        row.candidateManifestDigest === digest &&
        row.passed === true &&
        validInstant(row.testedAt) &&
        evidenceLink(row.evidence),
      "Invalid or duplicate upgrade evidence",
    );
  }
  exactObject(readiness.checks, readinessChecksV2, "readiness checks");
  for (const check of readinessChecksV2)
    assert(
      readiness.checks?.[check]?.passed === true &&
        typeof readiness.checks[check].evidence === "string" &&
        evidenceLink(readiness.checks[check].evidence),
      `Missing rehearsal evidence: ${check}`,
    );
  assert(
    Array.isArray(readiness.limitations) &&
      readiness.limitations.every((value) => typeof value === "string"),
    "Missing rehearsal limitations",
  );
  const setting = readiness.immutableReleases;
  assert(
    setting?.enabled === true &&
      setting.repository === candidate.repository &&
      setting.candidateHash === candidateHash(candidate) &&
      typeof setting.checkedBy === "string" &&
      setting.checkedBy.length > 0 &&
      validInstant(setting.checkedAt) &&
      evidenceLink(setting.evidence),
    "Missing bound maintainer immutable-release settings check",
  );
  return readiness;
}
