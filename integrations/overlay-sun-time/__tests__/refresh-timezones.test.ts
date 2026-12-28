import { createHash } from "node:crypto";
import { createZipArchiveSync, ZipEntry } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { downloadTimezones } from "../scripts/timezone-source.mjs";

const name = "timezones-with-oceans-now.geojson.zip";
const url = `https://github.com/evansiroky/timezone-boundary-builder/releases/download/2026c/${name}`;
const data = '{"type":"FeatureCollection","features":[]}';

function fixture(overrides = {}, entry = "combined-with-oceans-now.json") {
  const bytes = Buffer.concat([
    ...createZipArchiveSync([ZipEntry.createSync(entry, Buffer.from(data))]),
  ]);
  const asset = {
    name,
    browser_download_url: url,
    size: bytes.length,
    digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    ...overrides,
  };
  return vi
    .fn()
    .mockResolvedValueOnce(Response.json({ tag_name: "2026c", assets: [asset] }))
    .mockResolvedValueOnce(new Response(bytes));
}

describe("timezone boundary refresh", () => {
  it("reads only the expected GeoJSON member from the verified release", async () => {
    const request = fixture();
    const result = await downloadTimezones(request);
    expect(request).toHaveBeenNthCalledWith(2, url);
    expect(result.release).toBe("2026c");
    expect(result.geojson.toString("utf8")).toBe(data);
  });

  it.each([url.replace("github.com", "example.org"), url.replace("2026c", "2025a")])(
    "refuses an unexpected download URL %s before fetching it",
    async (browser_download_url) => {
      const request = fixture({ browser_download_url });
      await expect(downloadTimezones(request)).rejects.toThrow(/release URL/);
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects an oversized archive before downloading it", async () => {
    const request = fixture({ size: 2 ** 31 });
    await expect(downloadTimezones(request)).rejects.toThrow(/archive size/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([1, 4096])(
    "rejects a download that differs from its declared size of %i bytes",
    async (size) => {
      await expect(downloadTimezones(fixture({ size }))).rejects.toThrow(/archive size/);
    },
  );

  it("rejects a mismatched release checksum", async () => {
    await expect(
      downloadTimezones(fixture({ digest: `sha256:${"0".repeat(64)}` })),
    ).rejects.toThrow(/checksum/);
  });

  it("does not substitute another JSON file for the expected boundary data", async () => {
    await expect(downloadTimezones(fixture({}, "unrelated.json"))).rejects.toThrow(
      /combined-with-oceans-now/,
    );
  });
});
