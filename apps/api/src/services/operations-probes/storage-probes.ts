import {
  type FilesystemStatus,
  filesystemFor,
  type StorageStatus,
  storageLevel,
  type Unavailable,
} from "@openmapx/core/storage";
import type { KeyRule, Reading } from "../attention-observations";
import { readBackupSummary } from "../backup-status";
import type { Probe, ProbeOutput, SweepContext } from "../operations-sweep";
import { readStorageStatus } from "../storage-status";
import { OPERATIONS_ITEM_TEXT, operationsItem } from "./item-text";

const STORAGE_LOW = "storage-low:";
const STORAGE_RULE: KeyRule = { raiseAfter: 2, clearAfter: 2 };
/** Free space must exceed a threshold by this factor before a low filesystem reads good. */
const CLEAR_MARGIN = 1.1;
/** The backups filesystem warns below this multiple of the newest instance backup's size. */
const BACKUP_HEADROOM = 1.5;

const EMPTY: ProbeOutput = { readings: [], gone: [] };

/** Free space with the clear margin taken off, so a good reading lies above the band. */
const withMargin = (fs: FilesystemStatus): FilesystemStatus => ({
  ...fs,
  freeBytes: fs.freeBytes / CLEAR_MARGIN,
  freeInodes: fs.freeInodes === null ? null : fs.freeInodes / CLEAR_MARGIN,
});

/**
 * The storage probe's readings, one per reported filesystem. A filesystem
 * is low at its level when that is `warning` or `critical`; the one that
 * holds backups also warns when less than 1.5 times the newest instance
 * backup is free. It reads good only with 10 % to spare on every threshold;
 * between the two it gives no reading.
 */
export function storageReadings(
  status: StorageStatus | Unavailable,
  newestInstanceBytes: number | null | undefined,
  storedKeys: ReadonlySet<string>,
): ProbeOutput {
  if ("unavailable" in status) return EMPTY;
  const backups = filesystemFor(status, "backups");
  const needed =
    typeof newestInstanceBytes === "number" && newestInstanceBytes > 0
      ? newestInstanceBytes * BACKUP_HEADROOM
      : null;
  const readings: Reading[] = [];
  for (const fs of status.filesystems) {
    const key = `${STORAGE_LOW}${fs.id}`;
    const neededHere = fs === backups ? needed : null;
    const backupShort = neededHere !== null && fs.freeBytes < neededHere;
    if (fs.level !== "ok" || backupShort) {
      const severity = fs.level === "critical" ? "critical" : "warning";
      const text = OPERATIONS_ITEM_TEXT["storage-low"]({
        filesystem: fs.id,
        sharedWith: fs.sharedWith,
      });
      const detail =
        backupShort && fs.level === "ok"
          ? "Less than one and a half times the size of the newest instance backup is free."
          : undefined;
      readings.push({
        key,
        kind: "bad",
        rule: STORAGE_RULE,
        item: operationsItem(key, severity, detail ? { ...text, detail } : text),
      });
      continue;
    }
    if (fs === backups && newestInstanceBytes === undefined) continue;
    const roomy =
      storageLevel(withMargin(fs)) === "ok" &&
      (neededHere === null || fs.freeBytes / CLEAR_MARGIN >= neededHere);
    if (roomy) readings.push({ key, kind: "good", rule: STORAGE_RULE });
  }
  // A filesystem that now shares another entry is reported under that entry's key.
  const reported = new Set(status.filesystems.map((fs) => `${STORAGE_LOW}${fs.id}`));
  const gone = [...storedKeys].filter((key) => key.startsWith(STORAGE_LOW) && !reported.has(key));
  return { readings, gone };
}

export interface StorageProbeInput {
  status: StorageStatus | Unavailable;
  newestInstanceBytes: number | null | undefined;
}

/** What the storage probe reads in one sweep run. */
export type StorageProbeGather = (context: SweepContext) => Promise<StorageProbeInput>;

/** The measurement, and the newest instance backup's size unless the backups cannot be read. */
async function gatherStorageInput(): Promise<StorageProbeInput> {
  const status = await readStorageStatus();
  if ("unavailable" in status) return { status, newestInstanceBytes: undefined };
  try {
    return { status, newestInstanceBytes: (await readBackupSummary()).newestInstanceBytes };
  } catch {
    return { status, newestInstanceBytes: undefined };
  }
}

/** The probe that raises `storage-low:<filesystem>`. */
export function createStorageProbe(gather: StorageProbeGather = gatherStorageInput): Probe {
  return {
    name: "storage",
    prefixes: [STORAGE_LOW],
    async run(context) {
      if (!context.selfHosted) return EMPTY;
      const { status, newestInstanceBytes } = await gather(context);
      const storedKeys = new Set([...context.observations.keys(), ...context.itemKeys]);
      return storageReadings(status, newestInstanceBytes, storedKeys);
    },
  };
}
