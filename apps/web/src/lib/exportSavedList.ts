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
  const signal = fileSaveSignal();
  const blob = unwrapSavedResponse(
    await acquireSavedListExport(
      listId,
      { format },
      { ...options, timeoutMs: options.timeoutMs ?? 60_000 },
    ),
  );
  await downloadFile(blob, filename, signal);
}
