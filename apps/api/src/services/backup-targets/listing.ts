/**
 * This instance's copies on the off-host target, as their sidecars describe
 * them. Every sidecar read on a target goes through {@link readTargetSidecars},
 * which bounds the bytes it reads and binds each sidecar to the object it was
 * read from (`parseBackupSidecarObject`), so an instance never acts on a
 * neighbour's objects or on a sidecar that names another object.
 */
import { services } from "@openmapx/core/server";
import {
  BackupTargetError,
  type BackupTargetObject,
  type BackupTargetProvider,
} from "@openmapx/integration-framework/backup-target";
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
  sidecars: services.BackupSidecar[];
  unreadable: Array<{ object: string; reason: string }>;
  lifecycleRule: "present" | "unchecked";
  /** Why the last check refused the target, when it did; the expiry rule then reads as unchecked. */
  refusal: string | null;
  listedAt: string;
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
async function readSidecar(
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

const lifecycleRules = new Map<string, CheckOutcome>();

/**
 * Remembers what the target's last `check()` said about its expiry rule and,
 * when it refused the target, why.
 */
export function rememberLifecycleRule(
  targetId: string,
  rule: "present" | "unchecked",
  refusal: string | null = null,
): void {
  lifecycleRules.set(targetId, {
    rule,
    refusal: refusal === null ? null : refusal.slice(0, REFUSAL_MAX_LENGTH),
  });
}

/** The message of a refused `check()`, as the target page shows it. */
export function refusalText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text || "The target refused the check";
}

let generation = 0;
let cached: { key: string; startedAt: number; listing: TargetListing } | null = null;
let inFlight: {
  key: string;
  startedAt: number;
  generation: number;
  promise: Promise<TargetListing>;
} | null = null;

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
): Promise<TargetListing> {
  const signal = AbortSignal.timeout(LISTING_TIMEOUT_MS);
  const { objects } = await target.provider.list(`${instanceId}.`, signal);
  const read = await readTargetSidecars(target.provider, objects, signal);
  const sidecars: services.BackupSidecar[] = [];
  const unreadable: TargetListing["unreadable"] = [];
  for (const { object, parse } of read) {
    if (parse.ok) {
      if (parse.sidecar.instance === instanceId) sidecars.push(parse.sidecar);
    } else if (parse.instance === instanceId) {
      unreadable.push({ object, reason: parse.reason });
    }
  }
  sidecars.sort(
    (left, right) =>
      Date.parse(right.createdAt) - Date.parse(left.createdAt) || (left.name < right.name ? -1 : 1),
  );
  if (!lifecycleRules.has(target.id) && retentionDays !== null) {
    // Nothing in this process has checked the target yet. A refusal is
    // remembered too, so a refusing bucket is not probed at every listing;
    // the next copy checks again.
    try {
      rememberLifecycleRule(
        target.id,
        (await target.provider.check(retentionDays, signal)).lifecycleRule,
      );
    } catch (error) {
      rememberLifecycleRule(target.id, "unchecked", refusalText(error));
    }
  }
  const checked = lifecycleRules.get(target.id);
  return {
    targetId: target.id,
    sidecars,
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
  options: { maxAgeMs?: number } = {},
): Promise<TargetListing | null> {
  const target = activeBackupTarget();
  if (!target) return null;
  const inventory = await readBackupInventory();
  if (inventory.instanceId === null)
    throw new Error("The instance id is not known yet, so its copies cannot be listed");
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
    promise: listTarget(target, inventory.instanceId, inventory.retentionDays),
  };
  inFlight = read;
  try {
    const listing = await read.promise;
    if (read.generation === generation && (!cached || cached.startedAt <= read.startedAt))
      cached = { key, startedAt: read.startedAt, listing };
    return listing;
  } finally {
    if (inFlight === read) inFlight = null;
  }
}
