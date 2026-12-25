import { scheduleObjectUrlRevoke } from "./timers";

/** Hand a finished file to the browser, which saves it under `filename`. */
export function downloadFile(file: Blob, filename: string): void {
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
}
