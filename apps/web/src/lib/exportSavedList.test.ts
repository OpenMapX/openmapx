import { createApiClient } from "@openmapx/core";
import { afterEach, expect, it, vi } from "vitest";
import { dropFileSaves } from "@/stores/fileSaveStore";
import { nth } from "@/test";
import { exportSavedList } from "./exportSavedList";

const client = createApiClient({ baseUrl: "https://saved.example", credentials: "include" });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it.each(["session", "caller"])(
  "allows a slow export but stops when the %s cancels",
  async (source) => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const started = Promise.withResolvers<AbortSignal>();
    vi.stubGlobal(
      "fetch",
      (_input: unknown, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          if (!init.signal) throw new Error("Missing signal");
          started.resolve(init.signal);
          init.signal.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const download = exportSavedList("list", "gpx", "Trip.gpx", { client, signal: caller.signal });
    const signal = await started.promise;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(signal.aborted).toBe(false);
    if (source === "session") dropFileSaves();
    else caller.abort();
    await expect(download).rejects.toThrow();
    expect(signal.aborted).toBe(true);
  },
);

it.each([
  ["gpx", "application/gpx+xml", "<gpx>café</gpx>"],
  ["geojson", "application/geo+json", '{"type":"FeatureCollection","features":[]}'],
  ["kml", "application/vnd.google-earth.kml+xml", "<kml>café</kml>"],
] as const)(
  "downloads validated %s bytes through the configured application client",
  async (format, media, content) => {
    const blobs: Blob[] = [];
    const NativeUrl = URL;
    vi.stubGlobal(
      "URL",
      class extends NativeUrl {
        static override createObjectURL(blob: Blob) {
          blobs.push(blob);
          return "blob:https://saved.example/export";
        }
      },
    );
    let downloaded: string | undefined;
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloaded = this.download;
    });
    const fetch = vi.fn().mockResolvedValue(
      new Response(content, {
        headers: {
          "content-type": `${media}; charset=utf-8`,
          "content-disposition": `attachment; filename=Trip.${format}`,
        },
      }),
    );
    vi.stubGlobal("fetch", fetch);
    await exportSavedList("list/1", format, `Trip.${format}`, { client });
    expect(nth(fetch.mock.calls, 0)[0]).toBe(
      `https://saved.example/api/saved/lists/list%2F1/export?format=${format}`,
    );
    expect(downloaded).toBe(`Trip.${format}`);
    expect(blobs).toHaveLength(1);
    expect(nth(blobs, 0).type.split(";", 1)[0]).toBe(media);
    const text = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsText(nth(blobs, 0));
    });
    expect(text).toBe(content);
  },
);
it("does not create a browser download for an error representation", async () => {
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(Response.json({ error: "List not found" }, { status: 404 })),
  );
  await expect(exportSavedList("missing", "gpx", "Trip.gpx", { client })).rejects.toThrow("404");
  expect(click).not.toHaveBeenCalled();
});
