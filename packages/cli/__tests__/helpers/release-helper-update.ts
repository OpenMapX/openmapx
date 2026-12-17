/** An open update for finish and revert tests: the original generation, the
 * candidate's committed one, the update record, a held root lease and the
 * apply attempt that left the update open. Further attempts run as host-CLI
 * attempts under that root, so one test can run several. */
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  leaseRules,
  leaseStoreDirectory,
  openLeaseStore,
  rootLeaseId,
} from "@openmapx/core/build-artifacts";
import type {
  ExecutionRef,
  ReleaseAttemptRecord,
  ReleaseProgress,
  ReleaseUpdateRecord,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { commitRevisionId } from "../../src/release-helper/attempt";
import { ProgressWriter } from "../../src/release-helper/progress";
import { renderCandidate } from "../../src/release-helper/render";
import {
  clock,
  containerIdOf,
  docker,
  generationContainers,
  testClock,
} from "./release-helper-docker";
import {
  candidateOf,
  commitGeneration,
  emptyInstance,
  imageIdOf,
  releaseWith,
} from "./release-helper-instance";

export const U = "3d0f7c2e-5b8a-4e1f-9c6d-2a7b8e9f0a1b";
export const A1 = "8a2b4c6d-1e3f-4a5b-8c7d-9e0f1a2b3c4d";
export const T0 = 1_800_000_000_000;
export const HOUR = 3_600_000;
export const BACKUP_ID = "pre-update-0193";
export const PINNED = coreServices.RELEASE_PINNED_SERVICE_IDS as readonly string[];

export const current = releaseWith();
export const next = releaseWith(
  Object.fromEntries(
    coreServices.RELEASE_IMAGE_NAMES.map((name) => [
      name,
      `ghcr.io/openmapx/${name}@sha256:${"7".repeat(64)}`,
    ]),
  ),
  "v1.0.2",
);
export const candidate = candidateOf(next);
export const atCandidateHead: coreServices.DatabaseFingerprint = {
  newestMigrationAt: next.databaseMigrationHead.when,
  extensionMigrations: { count: 0, newestAppliedAt: null },
};
export const before: coreServices.DatabaseFingerprint = {
  ...atCandidateHead,
  newestMigrationAt: next.databaseMigrationHead.when - 86_400_000,
};

const owner: ExecutionRef = {
  executor: "ops-agent",
  principal: "api",
  executionId: `job1_${"a".repeat(32)}`,
  operationKey: `opk1_${"b".repeat(32)}`,
  operationFingerprint: "a".repeat(64),
  fingerprint: "b".repeat(64),
  deadlineAt: T0 + 26 * HOUR,
};

export interface OpenUpdate {
  rootDir: string;
  infraDir: string;
  G0: string;
  G1: string;
  update: ReleaseUpdateRecord;
  apply: ReleaseAttemptRecord;
  attempts: ReleaseAttemptRecord[];
}

export function composeFileOf(infraDir: string, revisionId: string): string {
  return realpathSync(coreServices.configurationGenerationComposeFile(infraDir, revisionId));
}

/**
 * An instance whose original generation enables the default selection and
 * `roots`, running its containers, with the candidate committed as the apply
 * attempt's generation (current) and the update record naming `backupId`.
 */
export async function openUpdate(
  input: { roots?: readonly string[]; backupId?: string | null } = {},
): Promise<OpenUpdate> {
  docker.reset();
  clock.t = T0;
  const rootDir = emptyInstance();
  const infraDir = join(rootDir, "infra", "docker");
  const selected = [
    ...coreServices.DEFAULT_SELECTED_SERVICE_IDS,
    "transitous-runner",
    ...(input.roots ?? []),
  ];
  coreServices.writeServiceSelectionFile(infraDir, selected);
  const G0 = await commitGeneration(rootDir, current, selected);
  docker.containers = generationContainers(composeFileOf(infraDir, G0));
  docker.database = atCandidateHead;
  const G1 = (
    await renderCandidate({
      rootDir,
      update: { to: candidate },
      commit: true,
      expectedCurrentRevisionId: G0,
      revisionId: commitRevisionId(U, A1),
    })
  ).revisionId;
  const update: ReleaseUpdateRecord = {
    version: 1,
    updateId: U,
    apiJobId: null,
    maintenanceId: null,
    from: {
      releaseId: current.release,
      manifestDigest: `sha256:${coreServices.releaseManifestDigest(current)}`,
      ociDigest: null,
      revisionId: G0,
      agentImageId: imageIdOf(current.images["ops-agent"]),
    },
    to: candidate,
    backupId: input.backupId === undefined ? BACKUP_ID : input.backupId,
    createdAt: new Date(T0).toISOString(),
  };
  const store = openLeaseStore({ directory: leaseStoreDirectory(infraDir), purpose: "test" });
  await store.update((leases) => {
    leaseRules.acquire(
      leases,
      { owner, ownerKind: "release.revert", targets: [...PINNED].sort() },
      T0,
    );
  });
  const apply: ReleaseAttemptRecord = {
    version: 1,
    updateId: U,
    attemptId: A1,
    mode: "apply",
    leaseId: rootLeaseId(owner),
    leaseChild: A1,
    deadlineAt: new Date(T0 + 24 * HOUR).toISOString(),
    launchedBy: "ops-agent",
    launcherContainerId: null,
  };
  const directory = coreServices.releaseUpdateDirectory(infraDir, U);
  coreServices.writeReleaseRecordAtomically(join(directory, "update.json"), update);
  coreServices.writeReleaseRecordAtomically(join(directory, "attempt-1.json"), apply);
  return { rootDir, infraDir, G0, G1, update, apply, attempts: [apply] };
}

/** Writes the next attempt file, a host-CLI attempt under the update's root. */
export function nextAttempt(
  open: OpenUpdate,
  mode: ReleaseAttemptRecord["mode"],
): ReleaseAttemptRecord {
  const attempt: ReleaseAttemptRecord = {
    ...open.apply,
    attemptId: randomUUID(),
    mode,
    leaseChild: null,
    launchedBy: "host-cli",
  };
  open.attempts.push(attempt);
  coreServices.writeReleaseRecordAtomically(
    join(
      coreServices.releaseUpdateDirectory(open.infraDir, U),
      `attempt-${open.attempts.length}.json`,
    ),
    attempt,
  );
  return attempt;
}

/** Records the progress `attempt` left, its fingerprint the update's `before`. */
export function leaveProgress(
  open: OpenUpdate,
  attempt: ReleaseAttemptRecord,
  progress: Omit<Partial<ReleaseProgress>, "services"> & {
    services?: { id: string; phase: string }[];
  },
): void {
  new ProgressWriter(open.infraDir, attempt, testClock).record({
    fingerprintBefore: { ...before, extensionMigrations: { ...before.extensionMigrations } },
    committedRevisionId: open.G1,
    ...progress,
    services: (progress.services ?? []).map((service) => ({ ...service, imageId: null })),
  });
}

/** Containers of these services as a generation created them. */
export function createdBy(open: OpenUpdate, revisionId: string, serviceIds: readonly string[]) {
  const fresh = generationContainers(composeFileOf(open.infraDir, revisionId)).filter((container) =>
    serviceIds.includes(container.serviceId),
  );
  docker.containers = [
    ...docker.containers.filter((container) => !serviceIds.includes(container.serviceId)),
    ...fresh.map((container) => ({
      ...container,
      id: containerIdOf(`${container.serviceId}@${revisionId}`),
    })),
  ];
}

/**
 * Writes the update's pre-update backup manifest, scoped to the platform
 * database as the update job takes it; `release` and `generation` default to
 * the update's original.
 */
export function writeBackup(
  open: OpenUpdate,
  manifest: {
    createdAt?: string;
    expiresAt?: string;
    manifestDigest?: string;
    generation?: string;
    dumpBytes?: number;
  } = {},
): void {
  const directory = join(open.infraDir, "backups", BACKUP_ID);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const createdAt = manifest.createdAt ?? new Date(T0 - HOUR).toISOString();
  writeFileSync(
    join(directory, "manifest.json"),
    JSON.stringify({
      formatVersion: coreServices.BACKUP_FORMAT_VERSION,
      instanceId: "4c1f3a52-8d0e-4b7a-9e21-6f5d8c3b2a10",
      name: BACKUP_ID,
      createdAt,
      expiresAt: manifest.expiresAt ?? coreServices.backupRetentionExpiry(createdAt, 36500),
      scope: "services",
      labels: {
        "openmapx.purpose": "pre-update",
        "openmapx.job": "0193",
        "openmapx.targetRelease": next.release,
        "openmapx.generation": manifest.generation ?? open.G0,
      },
      release: {
        release: current.release,
        manifestDigest: manifest.manifestDigest ?? coreServices.releaseManifestDigest(current),
        ociDigest: null,
      },
      databaseMigration: null,
      keys: { secretsKey: "c".repeat(64), erasureJournalKey: "d".repeat(64) },
      services: [{ id: "postgis", version: "1" }],
      components: [
        {
          kind: "database",
          service: "postgis",
          volume: "openmapx-pgdata",
          file: "postgis.dump",
          sizeBytes: manifest.dumpBytes ?? 1_000_000,
          sha256: "a".repeat(64),
          postgresUser: "postgres",
          postgresDb: "openmapx",
        },
      ],
    }),
    { mode: 0o600 },
  );
}
