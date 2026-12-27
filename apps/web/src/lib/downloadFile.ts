import { fileSaveSignal } from "@/stores/fileSaveStore";
import { isInstalledShell } from "./mobile/mobileShellEnvironment";
import { saveInApp } from "./mobile/saveInApp";
import { scheduleObjectUrlRevoke } from "./timers";

/** The name the server gave an attachment. */
export function attachmentName(headers: Headers, fallback: string): string {
  const match = /filename="([A-Za-z0-9][A-Za-z0-9._ -]*)"/.exec(
    headers.get("content-disposition") ?? "",
  );
  return match?.[1] ?? fallback;
}

/**
 * Saves a finished file under `filename`. A browser takes it as a download. The
 * phone app's web view has none, so there the system asks where to save it.
 *
 * If the file had to be loaded, pass the `fileSaveSignal()` from before that: a
 * file of a session that has ended is not saved. Resolves to false then, and
 * when the app did not save the file.
 */
export function downloadFile(
  file: Blob,
  filename: string,
  signal: AbortSignal = fileSaveSignal(),
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (isInstalledShell()) return saveInApp(file, filename, signal);
  const url = URL.createObjectURL(file);
  const anchor = document.createElement("a");
  try {
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = "noopener";
    document.body.append(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    scheduleObjectUrlRevoke(url);
  }
  return Promise.resolve(true);
}
