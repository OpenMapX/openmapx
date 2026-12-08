import { readFile } from "node:fs/promises";
import { parseUpdateStatusFile } from "@openmapx/core/ops";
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

/** `{ version: 1, state: "none" }` for a missing, unreadable or invalid file. */
async function readUpdateStatus(): Promise<UpdateMaintenanceStatus> {
  try {
    const bytes = await readFile(process.env.OPENMAPX_UPDATE_STATUS_FILE || UPDATE_STATUS_FILE);
    if (bytes.byteLength > MAX_STATUS_BYTES) return { version: 1, state: "none" };
    const status = parseUpdateStatusFile(JSON.parse(bytes.toString("utf8")));
    return status.state === "none"
      ? { version: 1, state: "none" }
      : { version: 1, state: status.state, toRelease: status.toRelease };
  } catch {
    return { version: 1, state: "none" };
  }
}

export async function GET(): Promise<Response> {
  // A service worker or browser cache must never answer with an earlier state.
  return Response.json(await readUpdateStatus(), { headers: { "Cache-Control": "no-store" } });
}
