import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { downloadFile } from "./downloadFile";

const createObjectURL = vi.fn(() => "blob:https://openmapx.example/file");
const revokeObjectURL = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const file = new Blob(["<gpx/>"], { type: "application/gpx+xml" });

it("saves the file under its name and releases it once the browser has read it", () => {
  let saved: { name: string; url: string } | undefined;
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved = { name: this.download, url: this.href };
  });
  void downloadFile(file, "Trip.gpx");
  expect(createObjectURL).toHaveBeenCalledWith(file);
  expect(saved).toEqual({ name: "Trip.gpx", url: "blob:https://openmapx.example/file" });
  expect(document.querySelectorAll("a[download]")).toHaveLength(0);
  expect(revokeObjectURL).not.toHaveBeenCalled();
  vi.runAllTimers();
  expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:https://openmapx.example/file");
});

it("saves no file of a session that has ended", async () => {
  await expect(downloadFile(file, "Trip.gpx", AbortSignal.abort())).resolves.toBe(false);
  expect(createObjectURL).not.toHaveBeenCalled();
});

it("cleans up when the browser rejects the download", () => {
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {
    throw new Error("Download rejected");
  });
  expect(() => downloadFile(file, "Trip.gpx")).toThrow("Download rejected");
  expect(document.querySelectorAll("a[download]")).toHaveLength(0);
  vi.runAllTimers();
  expect(revokeObjectURL).toHaveBeenCalledOnce();
});
