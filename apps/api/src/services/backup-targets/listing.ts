/**
 * This instance's copies on the off-host target, as their sidecars describe
 * them. Every sidecar read on a target goes through {@link readTargetSidecars},
 * which bounds the bytes it reads and binds each sidecar to the object it was
 * read from (`parseBackupSidecarObject`), so an instance never acts on a
 * neighbour's objects or on a sidecar that names another object.
 */
import { isDeepStrictEqual } from "node:util";
import { services } from "@openmapx/core/server";
import {
  BackupTargetError,
  type BackupTargetObject,
  type BackupTargetProvider,
} from "@openmapx/integration-framework/backup-target";
import type { BackupInventory } from "../backup-inventory";
import { readBackupInventory } from "../backup-status";
import { activeBackupTarget } from "./registry";

/** How long one listing answers later readers. */
export const TARGET_LISTING_CACHE_MS = 10 * 60_000;
/** A sidecar is a few kilobytes; eight hybrid recipients stay well below this. */
export const TARGET_SIDECAR_MAX_BYTES = 256 * 1024;

const SIDECAR_SUFFIX = ".omxbackup.json";
const SIDECAR_READS_AT_ONCE = 4;
const LISTING_TIMEOUT_MS = 120_000;

export interface TargetListing {
  targetId: string;
  /** Complete encrypted pairs only. */
  sidecars: services.BackupSidecar[];
  hasUnverifiedPayload: boolean;
  unreadable: Array<{ object: string; reason: string }>;
  lifecycleRule: "present" | "unchecked";
  /** Why the last check refused the bucket as unsafe, when it did; the expiry rule then reads as unchecked. */
  refusal: string | null;
  listedAt: string;
}

/** A shorter local ceiling does not invalidate an otherwise identical off-host copy. */
export function matchesCopy(
  local: BackupInventory["backups"][number],
  remote: services.BackupSidecar,
): boolean {
  if (
    !remote.payload.encrypted ||
    !local.manifestWithoutExpirySha256 ||
    remote.manifestBindingSha256 !==
      services.backupManifestBinding(remote, local.manifestWithoutExpirySha256)
  )
    return false;
  if (local.manifestDigest === remote.manifestSha256)
    return !local.expiresAt || Date.parse(local.expiresAt) === Date.parse(remote.expiresAt);
  return (
    local.expiresAt !== undefined &&
    Date.parse(local.expiresAt) < Date.parse(remote.expiresAt) &&
    Date.parse(local.createdAt) === Date.parse(remote.createdAt) &&
    local.scope === remote.scope &&
    local.release === (remote.release?.release ?? null) &&
    isDeepStrictEqual(local.labels, remote.labels)
  );
}

/** Only an encrypted payload of the recorded size completes a listed copy. */
export function payloadProblem(
  sidecar: services.BackupSidecar,
  sizes: ReadonlyMap<string, number>,
  local?: BackupInventory["backups"][number],
): string | null {
  if (!sidecar.payload.encrypted) return "Backup payload is not encrypted";
  const size = sizes.get(sidecar.payload.file);
  if (size === undefined) return "Backup payload is missing";
  if (size < services.minimumEncryptedPortableLength(sidecar.scope))
    return "Backup payload is too small for an encrypted backup";
  if (size !== sidecar.payload.sizeBytes) return "Backup payload size differs from the sidecar";
  // Compare against the local manifest when it describes this exact backup.
  // A reused name can refer to an independent copy. New sidecars also carry
  // the digest needed to detect inconsistent metadata after local pruning.
  const digest =
    local?.manifestDigest === sidecar.manifestSha256
      ? local.manifestWithoutExpirySha256
      : undefined;
  const bindingInput = digest ?? sidecar.manifestWithoutExpirySha256;
  if (
    !bindingInput ||
    (sidecar.manifestWithoutExpirySha256 && sidecar.manifestWithoutExpirySha256 !== bindingInput) ||
    sidecar.manifestBindingSha256 !== services.backupManifestBinding(sidecar, bindingInput)
  )
    return "Backup payload metadata is missing or bound to a different manifest";
  return null;
}

/** The objects whose names end like a sidecar; whose they are is the parser's decision. */
export function sidecarObjects(objects: readonly BackupTargetObject[]): BackupTargetObject[] {
  return objects.filter((object) => object.name.endsWith(SIDECAR_SUFFIX));
}

async function readBounded(stream: ReadableStream<Uint8Array>): Promise<Buffer | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.byteLength;
      if (length > TARGET_SIDECAR_MAX_BYTES) return null;
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function unparsed(objectName: string, reason: string): services.SidecarParse {
  const parsed = services.parseBackupSidecarObject(objectName, null);
  return parsed.ok ? parsed : { ...parsed, reason };
}

/** One sidecar object read and parsed; null when it was deleted since it was listed. */
export async function readSidecar(
  provider: BackupTargetProvider,
  object: BackupTargetObject,
  signal: AbortSignal,
): Promise<services.SidecarParse | null> {
  if (object.size > TARGET_SIDECAR_MAX_BYTES)
    return unparsed(object.name, "Backup sidecar is larger than a sidecar can be");
  let bytes: Buffer | null;
  try {
    bytes = await readBounded(await provider.get(object.name, signal));
  } catch (error) {
    if (error instanceof BackupTargetError && error.reason === "not-found") return null;
    throw error;
  }
  if (bytes === null)
    return unparsed(object.name, "Backup sidecar is larger than a sidecar can be");
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    return unparsed(object.name, "Backup sidecar is not JSON");
  }
  return services.parseBackupSidecarObject(object.name, raw);
}

/**
 * Reads and parses every sidecar object among `objects`, a few at a time. A
 * sidecar deleted since the listing is left out; any other read failure
 * fails the whole read.
 */
export async function readTargetSidecars(
  provider: BackupTargetProvider,
  objects: readonly BackupTargetObject[],
  signal: AbortSignal,
): Promise<Array<{ object: string; parse: services.SidecarParse }>> {
  const queue = sidecarObjects(objects);
  const results: Array<{ object: string; parse: services.SidecarParse } | null> = new Array(
    queue.length,
  ).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < queue.length) {
      const index = next;
      next += 1;
      const object = queue[index];
      if (!object) continue;
      signal.throwIfAborted();
      const parse = await readSidecar(provider, object, signal);
      if (parse) results[index] = { object: object.name, parse };
    }
  };
  await Promise.all(Array.from({ length: Math.min(SIDECAR_READS_AT_ONCE, queue.length) }, worker));
  return results.filter((entry) => entry !== null);
}

/** How much of a refusal's message the listing keeps. */
const REFUSAL_MAX_LENGTH = 512;

interface CheckOutcome {
  rule: "present" | "unchecked";
  refusal: string | null;
}

// Keyed by the provider: saved target settings set its integration up again,
// which registers a new provider, so what an earlier check said is forgotten.
const lifecycleRules = new WeakMap<BackupTargetProvider, CheckOutcome>();

/**
 * Remembers what the target's last `check()` said about its expiry rule and,
 * when it refused the bucket, why.
 */
export function rememberLifecycleRule(
  provider: BackupTargetProvider,
  rule: "present" | "unchecked",
  refusal: string | null = null,
): void {
  lifecycleRules.set(provider, {
    rule,
    refusal: refusal === null ? null : refusal.slice(0, REFUSAL_MAX_LENGTH),
  });
}

/**
 * Remembers a failed `check()`. Only a bucket the check refused as unsafe is
 * remembered, with why; any other failure, such as an unreachable target or
 * refused credentials, says nothing about the bucket, so it forgets the last
 * outcome and the next listing checks again.
 */
export function rememberCheckFailure(provider: BackupTargetProvider, error: unknown): void {
  if (error instanceof BackupTargetError && error.reason === "unsafe-bucket")
    rememberLifecycleRule(provider, "unchecked", error.message || "The target refused the bucket");
  else lifecycleRules.delete(provider);
}

let generation = 0;
let listedProvider: BackupTargetProvider | null = null;
let cached: { key: string; startedAt: number; listing: TargetListing } | null = null;
let inFlight: {
  key: string;
  startedAt: number;
  generation: number;
  promise: Promise<TargetListing>;
} | null = null;

/** Report only current evidence for this instance, without asking the provider. */
export function lastTargetListing(instanceId: string): TargetListing | null {
  const target = activeBackupTarget();
  if (
    !target ||
    target.provider !== listedProvider ||
    cached?.key !== `${target.id}\n${instanceId}` ||
    Date.now() - cached.startedAt > TARGET_LISTING_CACHE_MS
  )
    return null;
  return cached.listing;
}

/** Drops the cached listing; a copy and a retention run call this when they end. */
export function invalidateTargetListing(): void {
  generation += 1;
  cached = null;
  inFlight = null;
}

async function listTarget(
  target: { id: string; provider: BackupTargetProvider },
  instanceId: string,
  retentionDays: number | null,
  backups: BackupInventory["backups"],
): Promise<TargetListing> {
  const signal = AbortSignal.timeout(LISTING_TIMEOUT_MS);
  const { objects } = await target.provider.list(`${instanceId}.`, signal);
  const read = await readTargetSidecars(target.provider, objects, signal);
  const sizes = new Map(objects.map((o) => [o.name, o.size]));
  const local = new Map(backups.map((backup) => [backup.backupId, backup]));
  const sidecars: services.BackupSidecar[] = [];
  const unreadable: TargetListing["unreadable"] = [];
  for (const { object, parse } of read) {
    if (parse.ok) {
      if (parse.sidecar.instance !== instanceId) continue;
      const reason = payloadProblem(parse.sidecar, sizes, local.get(parse.sidecar.name));
      if (reason) unreadable.push({ object, reason });
      else sidecars.push(parse.sidecar);
    } else if (parse.instance === instanceId) {
      unreadable.push({ object, reason: parse.reason });
    }
  }
  sidecars.sort(
    (left, right) =>
      Date.parse(right.createdAt) - Date.parse(left.createdAt) || (left.name < right.name ? -1 : 1),
  );
  if (!lifecycleRules.has(target.provider) && retentionDays !== null) {
    // Nothing in this process has checked the target yet. A refused bucket
    // is remembered too, so it is not probed at every listing; the next copy
    // checks again.
    try {
      rememberLifecycleRule(
        target.provider,
        (await target.provider.check(retentionDays, signal)).lifecycleRule,
      );
    } catch (error) {
      rememberCheckFailure(target.provider, error);
    }
  }
  const verified = new Set(sidecars.map((sidecar) => sidecar.payload.file));
  const hasUnverifiedPayload = objects.some(
    ({ name }) =>
      (name.endsWith(".omxbackup") || name.endsWith(".omxbackup.age")) && !verified.has(name),
  );
  const checked = lifecycleRules.get(target.provider);
  return {
    targetId: target.id,
    sidecars,
    hasUnverifiedPayload,
    unreadable,
    lifecycleRule: checked?.rule ?? "unchecked",
    refusal: checked?.refusal ?? null,
    listedAt: new Date().toISOString(),
  };
}

/**
 * This instance's copies on the enabled target, or null when no target is
 * enabled. A listing started at most `maxAgeMs` ago (by default ten minutes)
 * answers, so concurrent readers share one; copies and retention runs drop it
 * when they end. Throws when the instance id is not known or the target
 * cannot be listed.
 */
export async function readTargetListing(
  options: {
    maxAgeMs?: number;
    inventory?: Pick<BackupInventory, "instanceId" | "retentionDays" | "backups">;
  } = {},
): Promise<TargetListing | null> {
  const target = activeBackupTarget();
  if (!target) return null;
  const inventory = options.inventory ?? (await readBackupInventory());
  if (inventory.instanceId === null)
    throw new Error("The instance id is not known yet, so its copies cannot be listed");
  // A listing of the provider that saved settings replaced answers no reader.
  if (target.provider !== listedProvider) {
    invalidateTargetListing();
    listedProvider = target.provider;
  }
  const key = `${target.id}\n${inventory.instanceId}`;
  const maxAgeMs = options.maxAgeMs ?? TARGET_LISTING_CACHE_MS;
  const now = Date.now();
  if (maxAgeMs > 0) {
    if (cached?.key === key && now - cached.startedAt <= maxAgeMs) return cached.listing;
    if (
      inFlight?.key === key &&
      inFlight.generation === generation &&
      now - inFlight.startedAt <= maxAgeMs
    )
      return inFlight.promise;
  }
  const read = {
    key,
    startedAt: now,
    generation,
    promise: listTarget(target, inventory.instanceId, inventory.retentionDays, inventory.backups),
  };
  inFlight = read;
  try {
    const listing = await read.promise;
    if (inFlight === read && read.generation === generation)
      cached = { key, startedAt: read.startedAt, listing };
    return listing;
  } catch (error) {
    if (inFlight === read) cached = null;
    throw error;
  } finally {
    if (inFlight === read) inFlight = null;
  }
}
