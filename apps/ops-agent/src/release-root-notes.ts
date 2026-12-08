/**
 * What the agent keeps about a finish or revert root beside the maintenance
 * records: why it holds the root instead of settling it, which
 * `release.status` reports, and since when the data links a finish owes have
 * failed for a passing reason, so a restart continues their retry window.
 * The file goes once the root's lease is released.
 */
import {
  type ControlInstallation,
  MAINTENANCE_NAMESPACE,
  readPrivateRecord,
  writePrivateRecord,
} from "@openmapx/core/build-artifacts";
import { RELEASE_ROOT_HOLD_REASONS, type ReleaseRootHold } from "@openmapx/core/ops";
import { z } from "zod";
import { installationState } from "../../../packages/core/src/build-artifacts/private-records";

const epochMs = z.number().int().nonnegative().safe();

const releaseRootNoteSchema = z.strictObject({
  version: z.literal(1),
  leaseId: z.uuid(),
  /** Null when the root's own row, which names it, cannot be read. */
  updateId: z.uuid().nullable(),
  held: z
    .strictObject({ reason: z.enum(RELEASE_ROOT_HOLD_REASONS), since: z.iso.datetime() })
    .nullable(),
  /** The owed data links' failures for a passing reason: how many, the first and the newest. */
  links: z
    .strictObject({
      failures: z.number().int().positive().safe(),
      firstFailureAt: epochMs,
      lastFailureAt: epochMs,
    })
    .nullable(),
});
export type ReleaseRootNote = z.infer<typeof releaseRootNoteSchema>;

const NOTE_SUFFIX = ".release-root.json";
const noteName = (leaseId: string) => `${z.uuid().parse(leaseId)}${NOTE_SUFFIX}`;

export interface ReleaseRootNotes {
  /** The root's note; null when it has none. Throws when it cannot be read. */
  read(leaseId: string): ReleaseRootNote | null;
  write(note: ReleaseRootNote): void;
  remove(leaseId: string): void;
  /** Every note that can be read. */
  list(): ReleaseRootNote[];
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** The notes of the agent's finish and revert roots, in its maintenance records' directory. */
export function releaseRootNotes(installation: ControlInstallation): ReleaseRootNotes {
  const state = () => installationState(installation);
  const read = (leaseId: string): ReleaseRootNote | null => {
    try {
      const note = releaseRootNoteSchema.parse(
        readPrivateRecord(state(), MAINTENANCE_NAMESPACE, noteName(leaseId)),
      );
      if (note.leaseId !== leaseId) throw Error("A release root note names another lease");
      return note;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  };
  return {
    read,
    write(note) {
      writePrivateRecord(
        state(),
        MAINTENANCE_NAMESPACE,
        noteName(note.leaseId),
        releaseRootNoteSchema.parse(note),
      );
    },
    remove(leaseId) {
      let directory: ReturnType<ReturnType<typeof state>["privateRoot"]["directory"]>;
      try {
        directory = state().privateRoot.directory(MAINTENANCE_NAMESPACE, false, true);
      } catch (error) {
        if (isMissing(error)) return;
        throw error;
      }
      try {
        directory.removeFile(noteName(leaseId));
      } catch (error) {
        if (!isMissing(error)) throw error;
      } finally {
        directory.close();
      }
    },
    list() {
      let names: string[];
      try {
        const directory = state().privateRoot.directory(MAINTENANCE_NAMESPACE, false, true);
        try {
          names = directory.list().filter((name) => name.endsWith(NOTE_SUFFIX));
        } finally {
          directory.close();
        }
      } catch (error) {
        if (isMissing(error)) return [];
        throw error;
      }
      return names.flatMap((name) => {
        try {
          const note = read(name.slice(0, -NOTE_SUFFIX.length));
          return note ? [note] : [];
        } catch {
          return [];
        }
      });
    },
  };
}

/** The holds `release.status` reports for an update: its roots', and those whose update is not known. */
export function releaseRootHolds(
  notes: readonly ReleaseRootNote[],
  updateId: string,
): ReleaseRootHold[] {
  return notes
    .filter((note) => note.held !== null && (note.updateId === updateId || note.updateId === null))
    .slice(0, 64)
    .map((note) => ({
      leaseId: note.leaseId,
      reason: (note.held as NonNullable<ReleaseRootNote["held"]>).reason,
      since: (note.held as NonNullable<ReleaseRootNote["held"]>).since,
    }));
}
