"use client";

import type { ExportFormat } from "@openmapx/core/saved-place-export";
import {
  exportSavedList as acquireSavedListExport,
  type OperationRequestOptions,
  unwrapSavedResponse,
} from "@openmapx/core/saved-places-sdk";
import { fileSaveSignal } from "@/stores/fileSaveStore";
import { downloadFile } from "./downloadFile";

export type { ExportFormat } from "@openmapx/core/saved-place-export";
export { SAVED_EXPORT_FORMATS as EXPORT_FORMATS } from "@openmapx/core/saved-place-export";

/**
 * Fetch a saved list's export from the API (cookie-authenticated) and trigger a
 * browser download. `filename` is the user-facing download name. Throws on a
 * non-OK response so the caller can surface an error.
 */
export async function exportSavedList(
  listId: string,
  format: ExportFormat,
  filename: string,
  options: OperationRequestOptions = {},
): Promise<void> {
  const session = fileSaveSignal();
  const signal = options.signal ? AbortSignal.any([session, options.signal]) : session;
  const blob = unwrapSavedResponse(
    await acquireSavedListExport(
      listId,
      { format },
      // The deadline includes the transfer of up to 200 MiB, even on mobile.
      { ...options, signal, timeoutMs: options.timeoutMs ?? 10 * 60_000 },
    ),
  );
  await downloadFile(blob, filename, signal);
}
