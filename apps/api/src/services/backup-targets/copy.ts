/**
 * `backup.copy.run`: one backup copied to the off-host target, then retention
 * on the target. The API hands the agent's stream to the provider while
 * hashing and counting it, and never parses it: with recipients set it is
 * ciphertext. Every manifest field the sidecar carries comes from
 * `backup.export.open`. The sidecar is written last, so a copy exists on the
 * target exactly when its sidecar does.
 *
 * A copy whose stream or upload fails while an update is active (a
 * release-mode prepare closes every stream) fails with exactly
 * `interrupted by update`, which the tick neither counts nor raises an item
 * for. A copy cut by a configuration handoff that replaces the agent fails
 * with the transport error and counts toward the tick's two failures per
 * backup: from the API it looks like any other cut stream, it takes two
 * handoffs during copies of the same backup to stop that backup's copies, and
 * the next day's backup is copied then anyway.
 */
import { createHash } from "node:crypto";
import { services } from "@openmapx/core/server";
import { assertValidBackupName } from "../admin-cli";
import { readActiveJobs } from "../backup-job-reads";
import { updateActive } from "../backup-schedule";
import { readBackupInventory, readBackupSettings } from "../backup-status";
import { openBackupStream } from "../backup-streams";
import { INTERRUPTED_BY_UPDATE } from "../job-interruption";
import type { JobContext } from "../job-runner";
import { readReleaseStatus } from "../release-status";
import { invalidateTargetListing, rememberLifecycleRule } from "./listing";
import { activeBackupTarget } from "./registry";
import { applyTargetRetention, targetNaming } from "./retention";

export { INTERRUPTED_BY_UPDATE };

export const NO_BACKUP_TARGET_MESSAGE = "No backup target is enabled";
/** How long the delete of an incomplete payload may take, apart from the job's own signal. */
const INCOMPLETE_DELETE_TIMEOUT_MS = 60_000;

class IncompleteCopy extends Error {
  constructor(name: string, received: number, expected: number) {
    super(`The copy of ${name} was incomplete (${received} of ${expected} bytes)`);
    this.name = "IncompleteCopy";
  }
}

/** Whether an update is active now, read afresh; an unreadable status counts as active. */
async function updateIsActive(): Promise<boolean> {
  try {
    const [activeJobs, status] = await Promise.all([
      readActiveJobs(),
      readReleaseStatus({ maxAgeMs: 0 }),
    ]);
    return updateActive({ activeJobs, releaseOpen: "unavailable" in status ? null : status.open });
  } catch {
    return true;
  }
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
  const [inventory, settings] = await Promise.all([
    readBackupInventory({ maxAgeMs: 0 }),
    readBackupSettings(),
  ]);
  const naming = targetNaming(inventory);
  if ("refused" in naming) throw new Error(naming.refused);
  const { instanceId, retentionDays } = naming;
  const signal = ctx.signal;

  const { lifecycleRule } = await provider.check(retentionDays, signal);
  rememberLifecycleRule(target.id, lifecycleRule);
  const { objects } = await provider.list(`${instanceId}.`, signal);
  // Existence decides, not readability: an unreadable sidecar of this name
  // still marks the copy as made, and retention removes it at its expiry.
  const sidecarName = services.sidecarObjectName(instanceId, name);
  const uploaded = !objects.some((object) => object.name === sidecarName);
  if (uploaded) await upload(ctx, target, instanceId, name);
  else await ctx.log(`${name} is on ${target.id} already`);

  const plan = await applyTargetRetention(
    target,
    { instanceId, retentionDays, keepOffHost: settings.keepOffHost, now: new Date() },
    signal,
  );
  const deleted = [...plan.deleteSidecars, ...plan.deletePayloads];
  if (deleted.length > 0) await ctx.log(`Deleted ${deleted.length} objects on ${target.id}`);
  return { name, targetId: target.id, uploaded, deleted };
}

async function upload(
  ctx: JobContext,
  target: NonNullable<ReturnType<typeof activeBackupTarget>>,
  instanceId: string,
  name: string,
): Promise<void> {
  const { provider } = target;
  const signal = ctx.signal;
  const opened = await openBackupStream(name, signal);
  if (opened.manifest.name !== name)
    throw new Error(`The agent opened ${opened.manifest.name} for ${name}`);
  const expected = opened.contentLength;
  const payloadName = services.payloadObjectName(instanceId, name, opened.encrypted);
  const hash = createHash("sha256");
  let received = 0;
  await ctx.log(`Copying ${name} (${expected} bytes) to ${target.id}`);
  try {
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
      (body) => provider.put(payloadName, body.pipeThrough(counted), expected, signal),
      signal,
    );
    if (received !== expected || stored.size !== expected)
      throw new IncompleteCopy(name, received === expected ? stored.size : received, expected);
  } catch (error) {
    await provider
      .delete(payloadName, AbortSignal.timeout(INCOMPLETE_DELETE_TIMEOUT_MS))
      .catch(() => {});
    if (signal.aborted) throw error;
    if (await updateIsActive()) throw new Error(INTERRUPTED_BY_UPDATE);
    // A plain error: the runner reads an AbortError or TimeoutError name as
    // its own deadline, and this failure is the copy's.
    throw new Error(error instanceof Error ? error.message : String(error));
  }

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
  const bytes = new TextEncoder().encode(`${JSON.stringify(sidecar, null, 2)}\n`);
  const sidecarName = services.sidecarObjectName(instanceId, name);
  const stored = await provider.put(sidecarName, bytesStream(bytes), bytes.byteLength, signal);
  if (stored.size !== bytes.byteLength) {
    await provider
      .delete(sidecarName, AbortSignal.timeout(INCOMPLETE_DELETE_TIMEOUT_MS))
      .catch(() => {});
    throw new Error(`The sidecar of ${name} was stored with ${stored.size} bytes`);
  }
  await ctx.log(`Copied ${name} to ${target.id}`);
}
