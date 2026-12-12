/**
 * `backup.copy.run`: one backup copied to the off-host target, then retention
 * on the target. The API hands the agent's stream to the provider while
 * hashing and counting it, and never parses it: with recipients set it is
 * ciphertext. Every manifest field the sidecar carries comes from
 * `backup.export.open`. The sidecar is written last. A retry checks the listed pair against the local manifest.
 *
 * A copy whose stream cannot be opened or read, or whose upload fails, while
 * an update is active (a release-mode prepare closes every stream) fails with
 * exactly `interrupted by update`. A copy whose stream answers 503, or is cut,
 * while a `platform.apply` job is active (a configuration handoff replaces the
 * agent and its stream route refuses meanwhile) fails with exactly
 * `interrupted by handoff`. A stream that fails while a restore job is active
 * fails with `interrupted by restore`, and one whose backup is no longer in
 * the agent's inventory with `interrupted by deletion`: a restore ends every
 * read and a prune the reads of the backups it deletes. The tick neither
 * counts these nor raises an item for them, and copies the newest backup again
 * on a later run. A cut stream without any of them is the copy's own failure
 * and counts.
 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { BackupStreamTransportError } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { assertValidBackupName } from "../admin-cli";
import { activeBackupInterruption, backupStreamCutBy } from "../backup-interruption";
import { readBackupInventory, readBackupSettings } from "../backup-status";
import { type OpenedBackupStream, openBackupStream } from "../backup-streams";
import {
  INTERRUPTED_BY_DELETION,
  INTERRUPTED_BY_HANDOFF,
  INTERRUPTED_BY_RESTORE,
  INTERRUPTED_BY_UPDATE,
} from "../job-interruption";
import type { JobContext } from "../job-runner";
import {
  invalidateTargetListing,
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
  INTERRUPTED_BY_RESTORE,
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
  // The agent refuses these too, but by then only an error class reaches the
  // job; refusing here names the cause.
  const unusable =
    inventory.recipients === undefined
      ? null
      : services.unusableRecipientsMessage(inventory.recipients, "nothing was copied");
  if (unusable !== null) throw new Error(unusable);
  const naming = targetNaming(inventory);
  if ("refused" in naming) throw new Error(naming.refused);
  const { instanceId, retentionDays } = naming;
  const local = inventory.backups.find((entry) => entry.backupId === name);
  if (!local) throw new Error(INTERRUPTED_BY_DELETION);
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
  if (!object) await upload(ctx, target, instanceId, name, local.manifestDigest);
  else {
    const parsed = await readSidecar(provider, object, signal);
    if (!parsed?.ok)
      throw new Error(`Cannot verify the sidecar for ${name}: ${parsed?.reason ?? "missing"}`);
    const problem = payloadProblem(parsed.sidecar, new Map(objects.map((o) => [o.name, o.size])));
    if (problem) throw new Error(`Incomplete copy of ${name}: ${problem}`);
    const previous = parsed.sidecar;
    if (local.expiresAt && Date.parse(local.expiresAt) < Date.parse(previous.expiresAt)) {
      await upload(ctx, target, instanceId, name, local.manifestDigest, previous);
    } else if (
      local.manifestDigest !== previous.manifestSha256 ||
      (local.expiresAt && local.expiresAt !== previous.expiresAt)
    ) {
      throw differentManifest(name, target.id);
    } else await ctx.log(`${name} is on ${target.id} already`);
  }

  const plan = await applyTargetRetention(
    target,
    { instanceId, retentionDays, keepOffHost: settings.keepOffHost, now: new Date() },
    signal,
  );
  const deleted = [...plan.deleteSidecars, ...plan.deletePayloads];
  if (deleted.length > 0) await ctx.log(`Deleted ${deleted.length} objects on ${target.id}`);
  return { name, targetId: target.id, uploaded, deleted };
}

function differentManifest(name: string, target: string) {
  return new Error(
    `The copy of ${name} on ${target} has a different manifest. Check both backups before removing either copy.`,
  );
}

async function upload(
  ctx: JobContext,
  target: NonNullable<ReturnType<typeof activeBackupTarget>>,
  instanceId: string,
  name: string,
  manifestDigest: string | undefined,
  previous?: services.BackupSidecar,
): Promise<void> {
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
    if (opened.manifestSha256 !== manifestDigest)
      throw new Error(`Backup ${name} changed before copying`);
    const expected = opened.contentLength;
    const file = services.payloadObjectName(instanceId, name, opened.encrypted);
    payloadName = file;
    if (!previous) await ctx.log(`Copying ${name} (${expected} bytes) to ${target.id}`);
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
    const stored = await opened.read(async (body) => {
      const stream = watchedSource(body, () => {
        sourceFailed = true;
      }).pipeThrough(counted);
      if (!previous) return provider.put(file, stream, expected, signal);
      // Hash the current export without overwriting the existing payload.
      await stream.pipeTo(new WritableStream(), { signal });
      return { size: received };
    }, signal);
    if (received !== expected || stored.size !== expected)
      throw new IncompleteCopy(name, received === expected ? stored.size : received, expected);
  } catch (error) {
    if (!previous && payloadName !== undefined)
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
    // A restore ends every read of a backup and a prune ends the reads of
    // the backups it deletes; neither is the copy's failure.
    const cut = streamFailed ? await backupStreamCutBy(name) : null;
    if (cut === "restore") throw new Error(INTERRUPTED_BY_RESTORE);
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
    payload: {
      file: payloadName,
      sizeBytes: expected,
      sha256: hash.digest("hex"),
      encrypted: opened.encrypted,
      recipients: opened.recipients,
    },
  });
  if (
    previous &&
    !(
      Date.parse(sidecar.expiresAt) < Date.parse(previous.expiresAt) &&
      isDeepStrictEqual(sidecar, {
        ...previous,
        expiresAt: sidecar.expiresAt,
        manifestSha256: sidecar.manifestSha256,
      })
    )
  )
    throw differentManifest(name, target.id);
  const bytes = new TextEncoder().encode(`${JSON.stringify(sidecar, null, 2)}\n`);
  const sidecarName = services.sidecarObjectName(instanceId, name);
  const stored = await provider.put(sidecarName, bytesStream(bytes), bytes.byteLength, signal);
  if (stored.size !== bytes.byteLength) {
    if (!previous)
      await provider
        .delete(sidecarName, AbortSignal.timeout(INCOMPLETE_DELETE_TIMEOUT_MS))
        .catch(() => {});
    throw new Error(`The sidecar of ${name} was stored with ${stored.size} bytes`);
  }
  await ctx.log(`Copied ${name} to ${target.id}`);
}
