import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import z from "zod/v4";
import { atomicWriteFileSync, atomicWriteJsonSync } from "../../utils/atomic-write.js";

const rollbackRecordSchema = z.strictObject({
  proposalId: z.uuid(),
  validationId: z.uuid(),
  slot: z.enum(["A", "B"]),
  epoch: z.string().min(1).max(512),
  manifestHash: z.string().regex(/^[a-f0-9]{64}$/),
  filesDigest: z.string().regex(/^[a-f0-9]{64}$/),
});

export type MotisSlot = "A" | "B";

export interface MotisSlotRecord {
  schemaVersion: 1;
  activeSlot: MotisSlot;
  previousHealthySlot?: MotisSlot;
  retainedRollback?: {
    proposalId: string;
    validationId: string;
    slot: MotisSlot;
    epoch: string;
    manifestHash: string;
    filesDigest: string;
  };
  datasetEpoch?: string;
  manifestHash?: string;
  activatedAt?: string;
}

/**
 * `data/motis`, which both MOTIS containers mount. `slots/A` and `slots/B`
 * hold the datasets; the `live` alias names the active slot, and the
 * `staging` alias exists only while the staging container should serve the
 * other slot. `slot-state.json` records the last slot that passed its probes.
 */
export interface MotisSlotLayout {
  root: string;
  slots: Record<MotisSlot, string>;
  liveAlias: string;
  stagingAlias: string;
  statePath: string;
  record: MotisSlotRecord;
}

const other = (slot: MotisSlot): MotisSlot => (slot === "A" ? "B" : "A");

function readRecord(path: string): MotisSlotRecord | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let parsed: MotisSlotRecord;
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw Error("MOTIS slot state must be a regular file");
    const bytes = Buffer.alloc(64 * 1024 + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length);
      if (!count) break;
      length += count;
    }
    if (length > 64 * 1024) throw Error("MOTIS slot state exceeds size limit");
    const after = fstatSync(fd),
      named = lstatSync(path);
    if (
      before.dev !== named.dev ||
      before.ino !== named.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      length !== after.size
    )
      throw Error("MOTIS slot state changed while reading");
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)),
    ) as MotisSlotRecord;
  } finally {
    closeSync(fd);
  }
  if (parsed.schemaVersion !== 1 || !["A", "B"].includes(parsed.activeSlot)) {
    throw new Error(`malformed MOTIS slot state at ${path}`);
  }
  if (parsed.previousHealthySlot !== undefined && !["A", "B"].includes(parsed.previousHealthySlot))
    throw Error("Malformed previous healthy slot");
  if (parsed.retainedRollback !== undefined) rollbackRecordSchema.parse(parsed.retainedRollback);
  return parsed;
}

/**
 * Read activation authority without repairing aliases, creating directories,
 * or writing state. Dashboard collectors must use this reader instead of
 * `ensureMotisSlotLayout`, which is intentionally mutating.
 */
export function readMotisSlotState(dataDir: string): MotisSlotRecord | null {
  const path = join(dataDir, "motis", "slot-state.json");
  const record = readRecord(path);
  if (
    record &&
    ((record.datasetEpoch !== undefined &&
      (typeof record.datasetEpoch !== "string" || record.datasetEpoch.length > 512)) ||
      (record.activatedAt !== undefined &&
        (typeof record.activatedAt !== "string" ||
          !Number.isFinite(Date.parse(record.activatedAt)))))
  ) {
    throw new Error("Malformed MOTIS activation evidence");
  }
  return record;
}

function replaceAlias(alias: string, target: string): void {
  // A fresh random name: symlinkSync never follows or replaces an existing entry.
  const temporary = `${alias}.tmp-${process.pid}-${randomUUID()}`;
  symlinkSync(relative(dirname(alias), target), temporary, "dir");
  renameSync(temporary, alias);
}

/** The paths of the slot layout below `dataDir`, without reading or changing anything. */
export function motisSlotPaths(dataDir: string) {
  const root = join(dataDir, "motis");
  return {
    root,
    slots: { A: join(root, "slots", "A"), B: join(root, "slots", "B") },
    liveAlias: join(root, "live"),
    stagingAlias: join(root, "staging"),
    statePath: join(root, "slot-state.json"),
  };
}

/**
 * Opens the slot layout: both slot directories, the recorded active slot
 * (A at first), the `live` alias pointing at it, and no `staging` alias.
 * Pointing `live` at the record is also how an interrupted swap recovers.
 */
export function ensureMotisSlotLayout(dataDir: string): MotisSlotLayout {
  const { root, slots, liveAlias, stagingAlias, statePath } = motisSlotPaths(dataDir);
  mkdirSync(slots.A, { recursive: true, mode: 0o700 });
  mkdirSync(slots.B, { recursive: true, mode: 0o700 });
  const existing = readRecord(statePath);
  const record: MotisSlotRecord = existing ?? { schemaVersion: 1, activeSlot: "A" };
  for (const alias of [liveAlias, stagingAlias])
    if (existsSync(alias) && !lstatSync(alias).isSymbolicLink())
      throw new Error(`${alias} must be a slot alias`);
  replaceAlias(liveAlias, slots[record.activeSlot]);
  rmSync(stagingAlias, { force: true });
  if (!existing) atomicWriteJsonSync(statePath, record, { durability: "full" });
  return { root, slots: { ...slots }, liveAlias, stagingAlias, statePath, record };
}

export const inactiveSlot = (layout: MotisSlotLayout): MotisSlot => other(layout.record.activeSlot);

/** The next build will overwrite this slot. A failed import must never become
 * a source for catalog rollback. Separately retained copies remain valid. */
export function beginMotisSlotReuse(layout: MotisSlotLayout): void {
  const record = { ...layout.record };
  delete record.previousHealthySlot;
  atomicWriteJsonSync(layout.statePath, record, { durability: "full" });
  layout.record = record;
}

export function commitMotisSlotActivation(
  layout: MotisSlotLayout,
  next: {
    activeSlot: MotisSlot;
    datasetEpoch: string;
    manifestHash: string;
    activatedAt: string;
  },
): MotisSlotRecord {
  const record: MotisSlotRecord = {
    schemaVersion: 1,
    activeSlot: next.activeSlot,
    previousHealthySlot: layout.record.activeSlot,
    ...(layout.record.retainedRollback ? { retainedRollback: layout.record.retainedRollback } : {}),
    datasetEpoch: next.datasetEpoch,
    manifestHash: next.manifestHash,
    activatedAt: next.activatedAt,
  };
  atomicWriteJsonSync(layout.statePath, record, { durability: "full" });
  layout.record = record;
  return record;
}

export function aliasSlot(
  layout: Pick<MotisSlotLayout, "slots" | "liveAlias" | "stagingAlias">,
  alias: "live" | "staging",
): MotisSlot | null {
  const path = alias === "live" ? layout.liveAlias : layout.stagingAlias;
  if (!existsSync(path) || !lstatSync(path).isSymbolicLink()) return null;
  const target = resolve(dirname(path), readlinkSync(path));
  return (
    (Object.entries(layout.slots).find(([, slotPath]) => resolve(slotPath) === target)?.[0] as
      | MotisSlot
      | undefined) ?? null
  );
}

/**
 * What a MOTIS container's wrapper (services/motis/scripts/openmapx-serve.sh)
 * last reported in `serving-<role>.json`: the slot it serves ("" while it
 * waits), the request it acted on and its phase.
 */
export interface MotisServingState {
  role: "live" | "staging";
  slot: string;
  request: string;
  phase: "waiting" | "importing" | "serving" | "failed";
  at: string;
}
export function readMotisServing(
  layout: Pick<MotisSlotLayout, "root">,
  role: "live" | "staging",
): MotisServingState | null {
  try {
    const value = JSON.parse(
      readFileSync(join(layout.root, `serving-${role}.json`), "utf8"),
    ) as MotisServingState;
    return value.role === role ? value : null;
  } catch {
    return null;
  }
}

/**
 * Points MOTIS back at the recorded slot after a transit job died: `live` names
 * that slot and staging serves nothing. Returns the roles whose wrapper has not
 * confirmed this yet and may still work on the other slot. A wrapper confirms
 * by naming the latest request, which it does only after it stopped what it ran
 * before; one that never wrote a state never ran on this data.
 */
export function settleMotisSlots(dataDir: string): ("live" | "staging")[] {
  const layout = motisSlotPaths(dataDir),
    record = readRecord(layout.statePath);
  if (!record) return [];
  return (["live", "staging"] as const).filter((role) => {
    const slot = role === "live" ? record.activeSlot : null;
    if (aliasSlot(layout, role) !== slot)
      requestMotisSlot(layout, role, slot, randomUUID().replaceAll("-", ""));
    if (!existsSync(join(layout.root, `serving-${role}.json`))) return false;
    const requestPath = join(layout.root, `restart-${role}.request`),
      request = existsSync(requestPath) ? readFileSync(requestPath, "utf8").trim() : "",
      state = readMotisServing(layout, role);
    return state?.request !== request || (state.slot !== "" && state.slot !== slot);
  });
}

export class MotisServingTimeout extends Error {}
export class MotisServingFailed extends Error {}

/**
 * Asks a MOTIS container to serve `slot` (null: to stop serving; undefined:
 * to restart on the slot its alias names). The request id is written before
 * the alias changes; see {@link awaitMotisSlot}.
 */
export function requestMotisSlot(
  layout: Pick<MotisSlotLayout, "root" | "slots" | "liveAlias" | "stagingAlias">,
  role: "live" | "staging",
  slot: MotisSlot | null | undefined,
  request: string,
): void {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(request)) throw Error("Invalid MOTIS request identifier");
  atomicWriteFileSync(join(layout.root, `restart-${role}.request`), `${request}\n`, {
    durability: "full",
    mode: 0o644,
  });
  const alias = role === "live" ? layout.liveAlias : layout.stagingAlias;
  if (slot) replaceAlias(alias, layout.slots[slot]);
  else if (slot === null) rmSync(alias, { force: true });
}

/**
 * Waits until a MOTIS container's wrapper confirms `request`. Only a report
 * naming that id and `slot` ("" when stopping, any slot when undefined) counts, so a report from before
 * the change, or about an earlier dataset, never does. The wrapper stops the
 * previous process before it starts the next one and reports a stop only once
 * the process is gone. `until: "acted"` returns once the wrapper started the
 * import; a failed import or server ends the wait at once.
 */
export async function awaitMotisSlot(
  layout: Pick<MotisSlotLayout, "root">,
  role: "live" | "staging",
  slot: MotisSlot | null | undefined,
  options: {
    request: string;
    until: "acted" | "serving";
    deadline: number;
    signal?: AbortSignal;
    pollMs?: number;
  },
): Promise<MotisServingState> {
  const expected = slot ?? "";
  for (;;) {
    options.signal?.throwIfAborted();
    const state = readMotisServing(layout, role);
    if (
      state &&
      state.request === options.request &&
      (slot === undefined ? state.slot !== "" : state.slot === expected)
    ) {
      if (state.phase === "failed")
        throw new MotisServingFailed(`MOTIS ${role} failed on slot ${expected}`);
      if (
        slot === null ||
        state.phase === "serving" ||
        (options.until === "acted" && state.phase === "importing")
      )
        return state;
    }
    if (Date.now() >= options.deadline)
      throw new MotisServingTimeout(
        `MOTIS ${role} did not confirm ${slot ? `slot ${slot}` : "stopping"} for request ${options.request}`,
      );
    await delay(options.pollMs ?? 1000, undefined, { signal: options.signal });
  }
}
