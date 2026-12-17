import { join } from "node:path";
import { z } from "zod";
import { OPS_RESULT_SCHEMAS } from "../ops/contract";
import { readOwnedStateFile } from "../services/deployment";

export const HOST_STATUS_FILE = "state/host-status/current.json";
export const HOST_UPDATE_CHECK_MS = 20_000;
export const HOST_STATUS_MAX_AGE_MS = 3 * 60_000;
const inspection = OPS_RESULT_SCHEMAS["services.inspect"];
export const hostStatusSchema = z.strictObject({
  at: z.number().int().positive(),
  services: inspection
    .extend({
      services: z.array(inspection.shape.services.element.omit({ actions: true })).max(256),
    })
    .nullable(),
  system: OPS_RESULT_SCHEMAS["system.inspect"].nullable(),
  storage: OPS_RESULT_SCHEMAS["host.storage.inspect"].nullable(),
  sources: OPS_RESULT_SCHEMAS["configuration.sources.inspect"].nullable(),
  postgres: OPS_RESULT_SCHEMAS["postgis.capacity.inspect"].nullable(),
  release: OPS_RESULT_SCHEMAS["release.status"]
    .pick({
      releaseLeaseHeld: true,
      engineHolds: true,
      environmentChanged: true,
      revertEnvironmentChanged: true,
      revertVariableNames: true,
    })
    .extend({
      attempt: z
        .strictObject({
          updateId: z.uuid(),
          attemptId: z.uuid(),
          // Null confirms that this attempt no longer holds a lease.
          state: OPS_RESULT_SCHEMAS["release.status"].shape.hostAttempt.unwrap().nullable(),
        })
        .optional(),
    }),
  backup: z
    .strictObject({
      recipients: z.array(z.string()).optional(),
      instanceId: z.string().nullable(),
      retentionDays: z.number().int().nullable(),
      verifying: z.boolean(),
      keys: z.strictObject({ secretsKey: z.string(), erasureJournalKey: z.string() }).nullable(),
    })
    .nullable(),
});
export type HostStatus = z.infer<typeof hostStatusSchema>;

/** A delayed timer or a stepped clock cannot supply evidence of current capacity or health. */
export function readHostStatus(infraDir: string, now = Date.now()): HostStatus | null {
  try {
    const file = readOwnedStateFile(join(infraDir, HOST_STATUS_FILE), 4 * 1024 * 1024);
    if (!file) return null;
    const value = hostStatusSchema.parse(JSON.parse(file.toString("utf8")));
    return value.at <= now && now - value.at < HOST_STATUS_MAX_AGE_MS ? value : null;
  } catch {
    return null;
  }
}

/**
 * Available bytes from `df -Pk`.
 */
export function parsePosixDfAvailableBytes(output: string): number {
  const lines = output
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const fields = lines.at(-1)?.split(/\s+/) ?? [];
  const availableBlocks = Number(fields[3]);
  if (!Number.isSafeInteger(availableBlocks) || availableBlocks < 0) {
    throw new Error("Could not parse available filesystem blocks from df -Pk");
  }
  const availableBytes = availableBlocks * 1024;
  if (!Number.isSafeInteger(availableBytes)) {
    throw new Error("Filesystem capacity exceeds JavaScript's safe integer range");
  }
  return availableBytes;
}
