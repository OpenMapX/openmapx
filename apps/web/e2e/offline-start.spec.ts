import { createHash } from "node:crypto";
import type { Page } from "playwright/test";
import { COLORS, expect, expectMapShare, test } from "./support";

const AREA = { west: 13.4, south: 52.5, east: 13.65, north: 52.65 };
const ZOOM = 10;
const PACKAGE_ID = `omp2-${"a".repeat(64)}`;

function varint(value: number): number[] {
  const bytes: number[] = [];
  let rest = value;
  for (; rest > 0x7f; rest = Math.floor(rest / 0x80)) bytes.push((rest % 0x80) | 0x80);
  return [...bytes, rest];
}

/** An uncompressed PMTiles archive in which `tile` is every tile of the zoom level. */
function archiveOf(tile: Uint8Array): Buffer {
  const tiles = 4 ** ZOOM;
  // One entry: the ID of the first tile, how many follow with the same bytes, length and offset.
  const root = [1, ...varint((tiles - 1) / 3), ...varint(tiles), ...varint(tile.length), 1];
  const metadata = Buffer.from("{}");
  const header = Buffer.alloc(127);
  header.write("PMTiles");
  header[7] = 3;
  const rootAt = header.length;
  const metadataAt = rootAt + root.length;
  const tilesAt = metadataAt + metadata.length;
  const sections = [rootAt, root.length, metadataAt, metadata.length, tilesAt, 0, tilesAt];
  for (const [index, value] of [...sections, tile.length, tiles, 1, 1].entries())
    header.writeBigUInt64LE(BigInt(value), 8 + index * 8);
  // Clustered, neither directories nor tiles compressed, vector tiles.
  header.set([1, 1, 1, 1, ZOOM, ZOOM], 96);
  for (const [index, degrees] of [AREA.west, AREA.south, AREA.east, AREA.north].entries())
    header.writeInt32LE(Math.round(degrees * 1e7), 102 + index * 4);
  return Buffer.concat([header, Buffer.from(root), metadata, tile]);
}

/** A downloaded area as the app records it, and its archive. */
async function downloadedArea(page: Page) {
  const tile = await page.request.get(`/tiles/data/openmapx/${ZOOM}/550/335.pbf`);
  const archive = archiveOf(await tile.body());
  const sha256 = createHash("sha256").update(archive).digest("hex");
  const now = Date.now();
  const record = {
    id: PACKAGE_ID,
    name: "Fixture area",
    status: "ready",
    bytesReceived: archive.length,
    bytesTotal: archive.length,
    verifiedPrefixBytes: archive.length,
    createdAt: now,
    updatedAt: now,
    downloadedAt: now,
    manifest: {
      schemaVersion: 2,
      packageId: PACKAGE_ID,
      requestKey: "fixture",
      dataset: {
        id: "openmapx",
        version: "fixture",
        generatedAt: "2026-06-01T00:00:00.000Z",
        sourceMaxZoom: 14,
        tileSchema: "openmaptiles",
      },
      coverage: { bbox: AREA, minZoom: ZOOM, maxZoom: ZOOM },
      archive: {
        url: `/api/offline/packages/${PACKAGE_ID}/archive`,
        contentType: "application/vnd.pmtiles",
        byteLength: archive.length,
        sha256,
        etag: `sha256-${sha256}`,
      },
      glyphs: {
        version: "fixture",
        urlTemplate: "/api/offline/packages/glyphs/fixture/{fontstack}/{range}.pbf",
      },
      attribution: ["© OpenStreetMap contributors"],
    },
  };
  return { record, archive: archive.toString("base64") };
}

type DownloadedArea = Awaited<ReturnType<typeof downloadedArea>>;

/** Leaves the browser with a downloaded area, as a finished download does. */
async function storeArea(page: Page, { record, archive }: DownloadedArea): Promise<void> {
  await page.evaluate(
    async ({ record, archive }) => {
      const glyphs = await caches.open("openmapx:offline-package-glyphs-fixture");
      await glyphs.put("/__openmapx/offline-glyphs/fixture/complete", new Response("{}"));
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const opening = indexedDB.open("openmapx:offline-packages");
        opening.onsuccess = () => resolve(opening.result);
        opening.onerror = () => reject(opening.error);
      });
      await new Promise<void>((resolve, reject) => {
        const change = database.transaction(["packages", "archives"], "readwrite");
        const blob = new Blob([Uint8Array.from(atob(archive), (byte) => byte.charCodeAt(0))]);
        change.objectStore("archives").put({ key: `${record.id}:ready`, blob });
        change.objectStore("packages").put({ ...record, recordVersion: 1, byteStore: "indexeddb" });
        change.oncomplete = () => resolve();
        change.onerror = () => reject(change.error);
      });
    },
    { record, archive },
  );
}

/** Stands in for the native half of the Android app, which keeps the downloaded area itself. */
function answerAsAndroidApp({ record, archive }: DownloadedArea): void {
  const nonce = "fixture";
  const bytes = atob(archive);
  const entry = { record, readyBytes: bytes.length, partialBytes: null };
  const answers: Record<string, (request: never) => [type: string, payload: object]> = {
    "web.hello": ({ maxProtocolVersion }: { maxProtocolVersion: number }) => [
      "native.hello",
      {
        shellVersion: "1.0.0",
        shellBuild: "1",
        selectedProtocolVersion: maxProtocolVersion,
        minProtocolVersion: maxProtocolVersion,
        maxProtocolVersion,
        platform: "android",
        capabilities: {
          groundNavigation: true,
          transitNavigation: true,
          backgroundLocation: true,
          localNotifications: true,
          speech: true,
          nativeArchiveStore: true,
        },
        permission: "denied",
        locationDriver: "native",
        activeSession: null,
      },
    ],
    "archive.list": () => ["archive.listed", { records: [entry] }],
    "archive.get": () => ["archive.record", entry],
    "archive.verify": () => ["archive.verified", { ok: true, byteLength: bytes.length }],
    "archive.stat": () => ["archive.status", { exists: true, byteLength: bytes.length }],
    "archive.read": ({ offset, length }: { offset: number; length: number }) => {
      const part = bytes.slice(offset, offset + length);
      const eof = offset + length >= bytes.length;
      return ["archive.chunk", { offset, data: btoa(part), byteLength: part.length, eof }];
    },
    // A complete download whose glyph ranges are empty, so the map draws no labels.
    "archive.glyph-read": ({ offset }: { offset: number }) => [
      "archive.glyph-chunk",
      { exists: true, offset, data: "", byteLength: 0, totalBytes: 0, eof: true },
    ],
  };
  Object.assign(window, {
    __OPENMAPX_MOBILE_CHANNEL__: { nonce },
    ReactNativeWebView: {
      postMessage(message: string) {
        const { type, messageId, payload, protocolVersion } = JSON.parse(message);
        const [replyType, reply] = answers[type]?.(payload as never) ?? [
          "native.error",
          { code: "unavailable" },
        ];
        const detail = {
          protocolVersion,
          type: replyType,
          messageId: crypto.randomUUID(),
          channelNonce: nonce,
          sentAtMs: Date.now(),
          payload: { ...reply, forMessageId: messageId },
        };
        setTimeout(() => window.dispatchEvent(new CustomEvent("openmapx:native", { detail })));
      },
    },
  });
}

test.use({ baseURL: "http://127.0.0.1:4313", serviceWorkers: "allow" });

test("a browser with a downloaded area opens its map without a connection", async ({
  context,
  errors,
  page,
}) => {
  // Requests fail on purpose; an exception in the page still fails the journey.
  errors.allowed.push(/^console\.error/);

  await page.goto("/");
  await expect(page.locator("canvas.maplibregl-canvas")).toBeVisible();
  await storeArea(page, await downloadedArea(page));
  await page.goto("/settings/offline");
  await expect(page.getByText("OpenMapX opens in this browser without a connection.")).toBeVisible({
    timeout: 60_000,
  });

  await context.setOffline(true);
  await page.goto("/");
  await expect(page.getByPlaceholder("Search OpenMapX")).toBeVisible();
  await expectMapShare(page, COLORS.lightWater, 0.4);

  await page.goto("/settings/offline");
  await page.getByRole("link", { name: "Open the map" }).click();
  await expectMapShare(page, COLORS.lightWater, 0.4);
});

test("the Android app opens the same map without a connection", async ({
  context,
  errors,
  page,
}) => {
  errors.allowed.push(/^console\.error/);

  await page.addInitScript(answerAsAndroidApp, await downloadedArea(page));
  await page.goto("/settings/offline");
  await expect(
    page.getByText("When you open the app without a connection, you can also search your areas."),
  ).toBeVisible({ timeout: 60_000 });

  await context.setOffline(true);
  await page.goto("/");
  await expect(page.getByPlaceholder("Search OpenMapX")).toBeVisible();
  await expectMapShare(page, COLORS.lightWater, 0.4);
});
