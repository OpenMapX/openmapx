/**
 * `backup.copy.run`: one backup copied to the off-host target, then retention
 * on the target. The API hands the agent's stream to the provider while
 * hashing and counting the ciphertext. Every manifest field the sidecar carries comes from
 * `backup.export.open`. The sidecar is written last. A retry checks the listed pair against the local manifest.
 *
 * A copy whose stream cannot be opened or read, or whose upload fails, while
 * a host update blocks new streams or replaces the agent fails with
 * exactly `interrupted by update`. A copy whose stream answers 503, or is cut,
 * while a `platform.apply` job is active (a configuration handoff replaces the
 * agent and its stream route refuses meanwhile) fails with exactly
 * `interrupted by handoff`. A stream that fails because its backup is no
 * longer in the agent's inventory fails with `interrupted by deletion`: a
 * prune ends the reads of the backups it deletes. The tick neither
 * counts these nor raises an item for them, and copies the newest backup again
 * on a later run. A cut stream without any of them is the copy's own failure
 * and counts.
 */
import { createHash } from "node:crypto";
import { BackupStreamTransportError } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { assertValidBackupName } from "../admin-cli";
import { backupExportRefusal } from "../backup-export";
import { activeBackupInterruption, backupStreamCutBy } from "../backup-interruption";
import type { BackupInventory } from "../backup-inventory";
import { readBackupInventory, readBackupSettings } from "../backup-status";
import { type OpenedBackupStream, openBackupStream } from "../backup-streams";
import {
  INTERRUPTED_BY_DELETION,
  INTERRUPTED_BY_HANDOFF,
  INTERRUPTED_BY_UPDATE,
} from "../job-interruption";
import type { JobContext } from "../job-runner";
import {
  invalidateTargetListing,
  matchesCopy,
  payloadProblem,
  readSidecar,
  rememberCheckFailure,
  rememberLifecycleRule,
} from "./listing";
import { activeBackupTarget, NO_BACKUP_TARGET_MESSAGE, targetNotSetUp } from "./registry";
import { applyTargetRetention, targetNaming } from "./retention";

export {
  INTERRUPTED_BY_DELETION,
  INTERRUPTED_BY_HANDOFF,
  INTERRUPTED_BY_UPDATE,
  NO_BACKUP_TARGET_MESSAGE,
};

/** How long the delete of an incomplete payload may take, apart from the job's own signal. */
const INCOMPLETE_DELETE_TIMEOUT_MS = 60_000;

class IncompleteCopy extends Error {
  constructor(name: string, received: number, expected: number) {
    super(`The copy of ${name} was incomplete (${received} of ${expected} bytes)`);
    this.name = "IncompleteCopy";
  }
}

/** The body as read, telling `onFailure` when reading the source itself failed. */
function watchedSource(
  body: ReadableStream<Uint8Array>,
  onFailure: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader.read();
      } catch (error) {
        onFailure();
        throw error;
      }
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

export async function handleBackupCopyJob(
  ctx: JobContext,
): Promise<{ name: string; targetId: string; uploaded: boolean; deleted: string[] }> {
  try {
    return await copyBackup(ctx);
  } finally {
    invalidateTargetListing();
  }
}

async function copyBackup(
  ctx: JobContext,
): Promise<{ name: string; targetId: string; uploaded: boolean; deleted: string[] }> {
  const name = ctx.payload.name;
  if (typeof name !== "string") throw new Error("A backup copy requires name");
  assertValidBackupName(name);
  const target = activeBackupTarget();
  if (!target) throw new Error(NO_BACKUP_TARGET_MESSAGE);
  const { provider } = target;
  const notSetUp = targetNotSetUp(provider);
  if (notSetUp) throw notSetUp;
  const [inventory, settings] = await Promise.all([
    readBackupInventory({ maxAgeMs: 0 }),
    readBackupSettings(),
  ]);
  const unusable = backupExportRefusal(inventory.recipients, "nothing was copied");
  if (unusable !== null) throw new Error(unusable);
  const naming = targetNaming(inventory);
  if ("refused" in naming) throw new Error(naming.refused);
  const { instanceId, retentionDays } = naming;
  const local = inventory.backups.find((entry) => entry.backupId === name);
  if (!local) throw new Error(INTERRUPTED_BY_DELETION);
  if (local.incompatibleKeys) throw new Error(`Backup ${name} requires another key set`);
  if (local.foreign) throw new Error(`Backup ${name} belongs to another instance`);
  const signal = ctx.signal;

  let lifecycleRule: "present" | "unchecked";
  try {
    ({ lifecycleRule } = await provider.check(retentionDays, signal));
  } catch (error) {
    // A failed check replaces whatever an earlier check found.
    rememberCheckFailure(provider, error);
    throw error;
  }
  rememberLifecycleRule(provider, lifecycleRule);
  const { objects } = await provider.list(`${instanceId}.`, signal);
  const sidecarName = services.sidecarObjectName(instanceId, name);
  const object = objects.find((o) => o.name === sidecarName);
  const uploaded = !object;
  if (!object) {
    // A failed upload cleans up its own object. Never replace or clean up a prior payload.
    const encrypted = services.payloadObjectName(instanceId, name, true);
    const plain = services.payloadObjectName(instanceId, name, false);
    if (objects.some(({ name }) => name === encrypted || name === plain))
      throw new Error(
        `A payload for ${name} already exists without a sidecar. Check it before retrying.`,
      );
    await upload(ctx, target, instanceId, local);
  } else {
    const parsed = await readSidecar(provider, object, signal);
    if (!parsed?.ok)
      throw new Error(`Cannot verify the sidecar for ${name}: ${parsed?.reason ?? "missing"}`);
    const problem = payloadProblem(
      parsed.sidecar,
      new Map(objects.map((o) => [o.name, o.size])),
      local,
    );
    if (problem) throw new Error(`Incomplete copy of ${name}: ${problem}`);
    if (!matchesCopy(local, parsed.sidecar))
      throw new Error(
        `The copy of ${name} on ${target.id} has a different manifest. Check both backups before removing either copy.`,
      );
  }

  const plan = await applyTargetRetention(
    target,
    { instanceId, retentionDays, keepOffHost: settings.keepOffHost, now: new Date() },
    signal,
    { expectedCopy: local, backups: inventory.backups },
  );
  if (plan.deleteSidecars.includes(sidecarName))
    throw new Error(`The target's retention policy removed the copy of ${name}`);
  await ctx.log(uploaded ? `Copied ${name} to ${target.id}` : `${name} is on ${target.id} already`);
  const deleted = [...plan.deleteSidecars, ...plan.deletePayloads];
  if (deleted.length > 0) await ctx.log(`Deleted ${deleted.length} objects on ${target.id}`);
  return { name, targetId: target.id, uploaded, deleted };
}

async function upload(
  ctx: JobContext,
  target: NonNullable<ReturnType<typeof activeBackupTarget>>,
  instanceId: string,
  local: BackupInventory["backups"][number],
): Promise<void> {
  const { backupId: name, manifestDigest, manifestWithoutExpirySha256 } = local;
  const { provider } = target;
  const signal = ctx.signal;
  const hash = createHash("sha256");
  let opened: OpenedBackupStream | undefined;
  let payloadName: string | undefined;
  let received = 0;
  let sourceFailed = false;
  try {
    opened = await openBackupStream(name, signal);
    if (opened.manifest.name !== name)
      throw new Error(`The agent opened ${opened.manifest.name} for ${name}`);
    if (!manifestWithoutExpirySha256 || opened.manifestSha256 !== manifestDigest)
      throw new Error(`Backup ${name} changed before copying`);
    const expected = opened.contentLength;
    const file = services.payloadObjectName(instanceId, name, opened.encrypted);
    payloadName = file;
    await ctx.log(`Copying ${name} (${expected} bytes) to ${target.id}`);
    // A short or long stream errors here before the provider can complete
    // the object, so a cut stream never stores a short payload.
    const counted = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > expected) throw new IncompleteCopy(name, received, expected);
        hash.update(chunk);
        controller.enqueue(chunk);
      },
      flush() {
        if (received !== expected) throw new IncompleteCopy(name, received, expected);
      },
    });
    const stored = await opened.read(
      (body) =>
        provider.put(
          file,
          watchedSource(body, () => {
            sourceFailed = true;
          }).pipeThrough(counted),
          expected,
          signal,
        ),
      signal,
    );
    if (received !== expected || stored.size !== expected)
      throw new IncompleteCopy(name, received === expected ? stored.size : received, expected);
  } catch (error) {
    if (payloadName !== undefined)
      await provider
        .delete(payloadName, AbortSignal.timeout(INCOMPLETE_DELETE_TIMEOUT_MS))
        .catch(() => {});
    if (signal.aborted) throw error;
    const interruption = await activeBackupInterruption();
    if (interruption === "update") throw new Error(INTERRUPTED_BY_UPDATE);
    // The stream refused (the route answers 503 while a handoff is pending),
    // could not be opened, or ended or failed before its last byte.
    const streamFailed =
      opened === undefined ||
      (error instanceof BackupStreamTransportError && error.status === 503) ||
      sourceFailed ||
      (error instanceof IncompleteCopy && received < opened.contentLength);
    if (interruption === "handoff" && streamFailed) throw new Error(INTERRUPTED_BY_HANDOFF);
    // A prune ends the reads of the backups it deletes; that is not the
    // copy's failure.
    const cut = streamFailed ? await backupStreamCutBy(name) : null;
    if (cut === "deletion") throw new Error(INTERRUPTED_BY_DELETION);
    // A plain error: the runner reads an AbortError or TimeoutError name as
    // its own deadline, and this failure is the copy's.
    throw new Error(error instanceof Error ? error.message : String(error));
  }
  const expected = opened.contentLength;

  const sidecar = services.buildBackupSidecar({
    instance: instanceId,
    manifest: opened.manifest,
    manifestSha256: opened.manifestSha256,
    manifestWithoutExpirySha256,
    payload: {
      file: payloadName,
      sizeBytes: expected,
      sha256: hash.digest("hex"),
      encrypted: opened.encrypted,
      recipients: opened.recipients,
    },
  });
  const bytes = new TextEncoder().encode(`${JSON.stringify(sidecar, null, 2)}\n`);
  const sidecarName = services.sidecarObjectName(instanceId, name);
  const stored = await provider.put(sidecarName, bytesStream(bytes), bytes.byteLength, signal);
  if (stored.size !== bytes.byteLength) {
    await provider
      .delete(sidecarName, AbortSignal.timeout(INCOMPLETE_DELETE_TIMEOUT_MS))
      .catch(() => {});
    throw new Error(`The sidecar of ${name} was stored with ${stored.size} bytes`);
  }
}
