import { open } from "node:fs/promises";
import { parseUpdateStatusFile } from "@openmapx/core/ops/release-helper-records";
import type { UpdateMaintenanceStatus } from "@/lib/updateMaintenance";

/**
 * The update status the release helper writes, as the maintenance page shows
 * it while the API is down. The container mounts the helper's directory
 * read-only at this path.
 */
const UPDATE_STATUS_FILE = "/var/lib/openmapx/update-status/update-status.json";
/** The helper's file is a few hundred bytes; anything far larger is not one. */
const MAX_STATUS_BYTES = 16 * 1024;

export const dynamic = "force-dynamic";

const NO_UPDATE: UpdateMaintenanceStatus = { version: 1, state: "none" };

/**
 * The file's bytes, or `null` when it is larger than {@link MAX_STATUS_BYTES}:
 * the size is checked before reading, and the read stops one byte past the
 * limit in case the file grows in between.
 */
async function readBoundedFile(path: string): Promise<Buffer | null> {
  const file = await open(path, "r");
  try {
    if ((await file.stat()).size > MAX_STATUS_BYTES) return null;
    const buffer = Buffer.alloc(MAX_STATUS_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return length > MAX_STATUS_BYTES ? null : buffer.subarray(0, length);
  } finally {
    await file.close();
  }
}

/** `{ version: 1, state: "none" }` for a missing, oversized, unreadable or invalid file. */
async function readUpdateStatus(): Promise<UpdateMaintenanceStatus> {
  try {
    const bytes = await readBoundedFile(
      process.env.OPENMAPX_UPDATE_STATUS_FILE || UPDATE_STATUS_FILE,
    );
    if (bytes === null) return NO_UPDATE;
    const status = parseUpdateStatusFile(JSON.parse(bytes.toString("utf8")));
    return status.state === "none"
      ? NO_UPDATE
      : { version: 1, state: status.state, toRelease: status.toRelease };
  } catch {
    return NO_UPDATE;
  }
}

export async function GET(): Promise<Response> {
  // A service worker or browser cache must never answer with an earlier state.
  return Response.json(await readUpdateStatus(), { headers: { "Cache-Control": "no-store" } });
}
