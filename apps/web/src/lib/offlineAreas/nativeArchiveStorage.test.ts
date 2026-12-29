import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { OfflineMapPackageManifest } from "@openmapx/core";
import {
  ARCHIVE_CHUNK_BYTES,
  MOBILE_PROTOCOL_MAX,
  type NativeToWebMessage,
  type WebToNativeType,
} from "@openmapx/core/navigation";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type BridgeClient, BridgeError, NativeCommandError } from "../mobile/bridgeClient";
import { CHANNEL_GLOBAL } from "../mobile/mobileShellEnvironment";
import {
  beginShellArchiveBridge,
  clearShellArchiveBridge,
  resolveShellArchiveBridge,
  waitForShellArchiveBridge,
} from "../mobile/nativeArchiveBridge";
import {
  ARCHIVE_CORRUPT_MESSAGE,
  NativeOfflinePackageStorage,
  nativeGlyphAssetKey,
} from "./nativeArchiveStorage";
import type { OfflinePackageApi } from "./packageApi";
import { downloadOfflinePackage, OFFLINE_PACKAGE_CHANGED_EVENT } from "./packageDownload";
import { registerOfflinePmtilesProtocol } from "./packageProtocol";
import { createOfflinePackageResolver, OfflinePackageOpenError } from "./packageResolver";
import { createOfflinePackageStorage, resetOfflinePackageStorageForTests } from "./packageStorage";
import {
  deleteOfflineGlyphCacheIfUnused,
  hasOfflineGlyphAssets,
  resolveOfflinePackageStyle,
  validateOfflineStyleAssets,
} from "./packageStyle";
import type { OfflinePackageRecord } from "./types";

const PACKAGE_ID = `omp2-${"d".repeat(64)}`;

function sha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let remaining = value;
  do {
    let byte = remaining % 128;
    remaining = Math.floor(remaining / 128);
    if (remaining > 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0);
  return bytes;
}

/** Build a minimal valid uncompressed PMTiles v3 archive with one MVT tile at z=0/x=0/y=0. */
function buildValidPmtiles(tilePayload = new Uint8Array([0x1a, 0x02, 0x0a, 0x00])): Uint8Array {
  // Uncompressed root directory with 1 entry: tileId=0, runLength=1, length=tilePayload.length, offset=0 (encoded as 1)
  const rootBytes = new Uint8Array([
    ...encodeVarint(1),
    ...encodeVarint(0),
    ...encodeVarint(1),
    ...encodeVarint(tilePayload.byteLength),
    ...encodeVarint(1),
  ]);
  const metadataBytes = new TextEncoder().encode(JSON.stringify({ name: "OpenMapX", minzoom: 0 }));
  const headerLength = 127;
  const rootOffset = headerLength;
  const metadataOffset = rootOffset + rootBytes.byteLength;
  const leafOffset = metadataOffset + metadataBytes.byteLength;
  const tileDataOffset = leafOffset;
  const total = tileDataOffset + tilePayload.byteLength;
  const buffer = new Uint8Array(total);
  buffer.set(new TextEncoder().encode("PMTiles"), 0);
  const view = new DataView(buffer.buffer);
  view.setUint8(7, 3);
  const writeU64 = (offset: number, value: number) => {
    let v = value;
    for (let i = 0; i < 8; i++) {
      view.setUint8(offset + i, v & 0xff);
      v = Math.floor(v / 256);
    }
  };
  writeU64(8, rootOffset);
  writeU64(16, rootBytes.byteLength);
  writeU64(24, metadataOffset);
  writeU64(32, metadataBytes.byteLength);
  writeU64(40, leafOffset);
  writeU64(48, 0);
  writeU64(56, tileDataOffset);
  writeU64(64, tilePayload.byteLength);
  writeU64(72, 1);
  writeU64(80, 1);
  writeU64(88, 1);
  view.setUint8(96, 1);
  view.setUint8(97, 1); // NONE internal compression
  view.setUint8(98, 1); // NONE tile compression
  view.setUint8(99, 1); // MVT
  view.setUint8(100, 0); // minZoom
  view.setUint8(101, 0); // maxZoom
  view.setInt32(102, -10_000_000, true); // west -1
  view.setInt32(106, -10_000_000, true); // south -1
  view.setInt32(110, 10_000_000, true); // east 1
  view.setInt32(114, 10_000_000, true); // north 1
  buffer.set(rootBytes, rootOffset);
  buffer.set(metadataBytes, metadataOffset);
  buffer.set(tilePayload, tileDataOffset);
  return buffer;
}

function makeManifest(archiveBytes: Uint8Array, packageId = PACKAGE_ID): OfflineMapPackageManifest {
  const sha = sha256Hex(archiveBytes);
  return {
    schemaVersion: 2,
    packageId,
    requestKey: "fixture",
    dataset: {
      id: "openmapx",
      version: "2026-01",
      generatedAt: "2026-01-01T00:00:00.000Z",
      sourceMaxZoom: 14,
      tileSchema: "openmaptiles",
    },
    coverage: {
      bbox: { west: -1, south: -1, east: 1, north: 1 },
      minZoom: 0,
      maxZoom: 0,
    },
    archive: {
      url: `/api/offline/packages/${packageId}/archive`,
      contentType: "application/vnd.pmtiles",
      byteLength: archiveBytes.byteLength,
      sha256: sha,
      etag: `sha256-${sha}`,
    },
    glyphs: {
      version: "glyphs-v1",
      urlTemplate: "/api/offline/packages/glyphs/glyphs-v1/{fontstack}/{range}.pbf",
    },
    attribution: ["© OpenStreetMap contributors"],
  };
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i] ?? 0);
  return btoa(binary);
}

function fromBase64(encoded: string): Uint8Array {
  if (!encoded) return new Uint8Array(0);
  const binary = atob(encoded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** In-memory native bridge server matching the Swift/Kotlin ArchiveStore semantics. */
function createFakeArchiveBridge() {
  const records = new Map<string, OfflinePackageRecord>();
  const partial = new Map<string, Uint8Array>();
  const ready = new Map<string, Uint8Array>();
  const glyphs = new Map<string, Map<string, Uint8Array>>();
  const glyphParts = new Map<string, Uint8Array>();

  const wrap = (type: NativeToWebMessage["type"], payload: Record<string, unknown>) =>
    ({
      protocolVersion: MOBILE_PROTOCOL_MAX,
      type,
      messageId: "n1",
      channelNonce: "nonce-1",
      sentAtMs: Date.now(),
      payload: { ...payload, forMessageId: "w1" },
    }) as NativeToWebMessage;

  const client: Pick<BridgeClient, "request"> = {
    async request(type: WebToNativeType, rawPayload: unknown) {
      const p = rawPayload as Record<string, unknown>;
      switch (type) {
        case "archive.list":
          return wrap("archive.listed", {
            records: [...records.values()].map((record) => ({
              record: structuredClone(record),
              readyBytes: ready.get(record.id)?.byteLength ?? null,
              partialBytes: partial.get(record.id)?.byteLength ?? null,
            })),
          });
        case "archive.get": {
          const id = p.packageId as string;
          const record = records.get(id);
          return wrap("archive.record", {
            record: record ? structuredClone(record) : null,
            readyBytes: ready.get(id)?.byteLength ?? null,
            partialBytes: partial.get(id)?.byteLength ?? null,
          });
        }
        case "archive.put": {
          const record = p.record as OfflinePackageRecord;
          if (
            p.reconcileFrom !== undefined &&
            records.get(record.id)?.updatedAt !== p.reconcileFrom
          )
            throw new NativeCommandError("invalid-data");
          records.set(record.id, structuredClone(record));
          return wrap("archive.ok", {});
        }
        case "archive.delete": {
          const id = p.packageId as string;
          records.delete(id);
          partial.delete(id);
          ready.delete(id);
          return wrap("archive.ok", {});
        }
        case "archive.stat": {
          const id = p.packageId as string;
          const map = p.stage === "ready" ? ready : partial;
          const buf = map.get(id);
          return wrap("archive.status", {
            exists: buf !== undefined,
            byteLength: buf?.byteLength ?? 0,
          });
        }
        case "archive.read": {
          const id = p.packageId as string;
          const offset = p.offset as number;
          const length = p.length as number;
          const map = p.stage === "ready" ? ready : partial;
          const buf = map.get(id);
          if (!buf) {
            if (p.stage === "ready") throw new NativeCommandError("not-found");
            return wrap("archive.chunk", { offset, data: "", byteLength: 0, eof: true });
          }
          const slice = buf.slice(offset, Math.min(buf.byteLength, offset + length));
          return wrap("archive.chunk", {
            offset,
            data: toBase64(slice),
            byteLength: slice.byteLength,
            eof: offset + slice.byteLength >= buf.byteLength,
          });
        }
        case "archive.append": {
          const id = p.packageId as string;
          const chunk = fromBase64(p.data as string);
          const prev = partial.get(id) ?? new Uint8Array(0);
          const next = new Uint8Array(prev.byteLength + chunk.byteLength);
          next.set(prev, 0);
          next.set(chunk, prev.byteLength);
          partial.set(id, next);
          return wrap("archive.written", { byteLength: next.byteLength });
        }
        case "archive.truncate": {
          const id = p.packageId as string;
          const size = p.size as number;
          const prev = partial.get(id) ?? new Uint8Array(0);
          const next = prev.slice(0, size);
          partial.set(id, next);
          return wrap("archive.written", { byteLength: next.byteLength });
        }
        case "archive.finalize": {
          const id = p.packageId as string;
          const record = records.get(id);
          const bytes = partial.get(id);
          if (!record || !bytes) throw new NativeCommandError("not-found");
          if (bytes.byteLength !== record.manifest.archive.byteLength) {
            partial.delete(id);
            throw new NativeCommandError("size-mismatch");
          }
          const digest = sha256Hex(bytes);
          if (digest !== record.manifest.archive.sha256) {
            partial.delete(id);
            throw new NativeCommandError("checksum-mismatch");
          }
          ready.set(id, bytes);
          partial.delete(id);
          return wrap("archive.finalized", { byteLength: bytes.byteLength, sha256: digest });
        }
        case "archive.verify": {
          const id = p.packageId as string;
          const record = records.get(id);
          const bytes = ready.get(id);
          if (!record || !bytes) {
            return wrap("archive.verified", { ok: false, byteLength: 0, reason: "missing" });
          }
          if (bytes.byteLength !== record.manifest.archive.byteLength) {
            ready.delete(id);
            return wrap("archive.verified", {
              ok: false,
              byteLength: bytes.byteLength,
              reason: "size-mismatch",
            });
          }
          if (sha256Hex(bytes) !== record.manifest.archive.sha256) {
            ready.delete(id);
            return wrap("archive.verified", {
              ok: false,
              byteLength: bytes.byteLength,
              reason: "checksum-mismatch",
            });
          }
          return wrap("archive.verified", { ok: true, byteLength: bytes.byteLength });
        }
        case "archive.estimate":
          return wrap("archive.estimated", { usage: 1024, available: 1_000_000_000 });
        case "archive.glyph-read": {
          const version = p.version as string;
          const assetKey = p.assetKey as string;
          const offset = p.offset as number;
          const bytes = glyphs.get(version)?.get(assetKey);
          if (!bytes) {
            return wrap("archive.glyph-chunk", {
              exists: false,
              offset,
              data: "",
              byteLength: 0,
              totalBytes: 0,
              eof: true,
            });
          }
          const slice = bytes.slice(
            offset,
            Math.min(bytes.byteLength, offset + ARCHIVE_CHUNK_BYTES),
          );
          return wrap("archive.glyph-chunk", {
            exists: true,
            offset,
            data: toBase64(slice),
            byteLength: slice.byteLength,
            totalBytes: bytes.byteLength,
            eof: offset + slice.byteLength >= bytes.byteLength,
          });
        }
        case "archive.glyph-write": {
          const version = p.version as string;
          const assetKey = p.assetKey as string;
          const offset = p.offset as number;
          const eof = p.eof as boolean;
          const chunk = fromBase64(p.data as string);
          const partKey = `${version}:${assetKey}`;
          const prev =
            offset === 0 ? new Uint8Array(0) : (glyphParts.get(partKey) ?? new Uint8Array(0));
          const next = new Uint8Array(prev.byteLength + chunk.byteLength);
          next.set(prev, 0);
          next.set(chunk, prev.byteLength);
          if (eof) {
            let bucket = glyphs.get(version);
            if (!bucket) {
              bucket = new Map();
              glyphs.set(version, bucket);
            }
            bucket.set(assetKey, next);
            glyphParts.delete(partKey);
          } else {
            glyphParts.set(partKey, next);
          }
          return wrap("archive.ok", {});
        }
        case "archive.glyph-delete": {
          const version = p.version as string;
          const assetKey = p.assetKey as string | undefined;
          if (assetKey) glyphs.get(version)?.delete(assetKey);
          else glyphs.delete(version);
          return wrap("archive.ok", {});
        }
        default:
          throw new NativeCommandError("unsupported-capability");
      }
    },
  };

  return { client, records, partial, ready, glyphs };
}

function nativeDownload() {
  const fake = createFakeArchiveBridge();
  const storage = new NativeOfflinePackageStorage({ getClient: async () => fake.client });
  const bytes = buildValidPmtiles();
  const manifest = makeManifest(bytes);
  const api = {
    openArchive: vi.fn(
      async () => new Response(bytes.slice(), { headers: { etag: manifest.archive.etag } }),
    ),
  } as unknown as OfflinePackageApi;
  return { fake, storage, manifest, api, bytes };
}

async function downloadedArea() {
  const { fake, storage, manifest, api } = nativeDownload();
  const record = await downloadOfflinePackage(api, storage, manifest);
  return { fake, storage, manifest, api, record };
}

afterEach(() => {
  clearShellArchiveBridge();
  resetOfflinePackageStorageForTests();
  delete (globalThis as Record<string, unknown>)[CHANNEL_GLOBAL];
  vi.unstubAllGlobals();
});

describe("NativeOfflinePackageStorage", () => {
  it("lists reserved bytes, prevents serving or replacing them, and requires explicit removal", async () => {
    const entry = {
      packageId: PACKAGE_ID,
      state: "unsupported",
      readyBytes: 123456,
      partialBytes: 5,
    };
    const request = vi.fn(
      async (type: WebToNativeType) =>
        ({
          type:
            type === "archive.list"
              ? "archive.listed"
              : type === "archive.get"
                ? "archive.record"
                : "archive.ok",
          payload: type === "archive.list" ? { records: [entry] } : entry,
        }) as NativeToWebMessage,
    );
    const storage = new NativeOfflinePackageStorage({ getClient: async () => ({ request }) });
    const areas = await storage.list();
    expect(areas).toEqual([
      expect.objectContaining({
        id: PACKAGE_ID,
        status: "unsupported",
        bytesReceived: 123461,
        unavailable: entry,
      }),
    ]);
    const resolver = createOfflinePackageResolver(storage, { tileSchema: "openmaptiles" });
    await resolver.refresh();
    expect(resolver.compatiblePackageIds()).toEqual([]);
    await expect(storage.openReady(PACKAGE_ID)).rejects.toThrow();
    await expect(
      downloadOfflinePackage({} as OfflinePackageApi, storage, makeManifest(buildValidPmtiles())),
    ).rejects.toThrow(/unsupported/i);
    await expect(storage.delete(PACKAGE_ID)).rejects.toThrow();
    expect(
      request.mock.calls.every(([type]) => type === "archive.list" || type === "archive.get"),
    ).toBe(true);
    await storage.delete(PACKAGE_ID, { ...entry, state: "unsupported" });
    expect(request).toHaveBeenLastCalledWith(
      "archive.delete",
      { packageId: PACKAGE_ID, unavailable: entry },
      expect.anything(),
    );
  });

  it.each(["missing", "truncated", "finalized"] as const)(
    "keeps healthy areas when concurrent lists reconcile a %s archive",
    async (state) => {
      const { storage, fake, record } = await downloadedArea();
      const id = `omp2-${"a".repeat(64)}`;
      const bytes = buildValidPmtiles();
      fake.records.set(id, {
        ...record,
        id,
        manifest: makeManifest(bytes, id),
        updatedAt: 1,
        status: state === "finalized" ? "verifying" : "ready",
      });
      if (state !== "missing")
        fake.ready.set(id, state === "finalized" ? bytes : bytes.slice(0, 1));
      const requests = vi.spyOn(fake.client, "request");

      const lists = await Promise.all([storage.list(), storage.list()]);
      const current = fake.records.get(id);
      expect(current?.status).toBe(state === "finalized" ? "ready" : "error");
      for (const list of lists) {
        expect(list).toHaveLength(2);
        expect(list).toContainEqual(record);
        expect(list).toContainEqual(current);
      }
      expect(requests.mock.calls.filter(([type]) => type === "archive.get")).toHaveLength(1);
    },
  );

  it.each(["removed-file", "new-record", "unchanged"])(
    "only tolerates a stale native verification when the snapshot changed (%s)",
    async (change) => {
      const { storage, fake, record } = await downloadedArea();
      const verifying = { ...record, status: "verifying" as const, updatedAt: 1 };
      fake.records.set(PACKAGE_ID, verifying);
      const request = fake.client.request;
      const refusal = new NativeCommandError("invalid-data");
      fake.client.request = (type, payload, options) => {
        if (type === "archive.verify") {
          if (change === "removed-file") fake.ready.delete(PACKAGE_ID);
          if (change === "new-record") fake.records.set(PACKAGE_ID, record);
          throw refusal;
        }
        return request(type, payload, options);
      };
      if (change === "unchanged") await expect(storage.list()).rejects.toBe(refusal);
      else expect(await storage.list()).toEqual([change === "new-record" ? record : verifying]);
    },
  );

  it("still excludes a bad file when the shell times out recording damage", async () => {
    const { fake, record } = await downloadedArea();
    const onCorrupt = vi.fn();
    const storage = new NativeOfflinePackageStorage({
      getClient: async () => fake.client,
      onCorrupt,
    });
    fake.records.set(PACKAGE_ID, { ...record, status: "verifying" });
    fake.ready.set(PACKAGE_ID, new Uint8Array(record.bytesTotal));
    const request = fake.client.request;
    fake.client.request = (type, payload, options) => {
      if (type === "archive.put") throw new BridgeError("timeout");
      return request(type, payload, options);
    };
    expect(await storage.list()).toMatchObject([
      { status: "error", lastError: { code: "ARCHIVE_CORRUPT" } },
    ]);
    expect(onCorrupt).toHaveBeenCalledWith(PACKAGE_ID);
  });

  it.each(["ready", "verifying"] as const)(
    "keeps other areas when a %s status write times out",
    async (status) => {
      const { storage, fake, record } = await downloadedArea();
      const id = `omp2-${"a".repeat(64)}`;
      const bytes = buildValidPmtiles();
      fake.records.set(id, { ...record, id, manifest: makeManifest(bytes, id), status });
      fake.ready.set(id, status === "ready" ? bytes.slice(0, 1) : bytes);
      const request = fake.client.request;
      fake.client.request = (type, payload, options) => {
        if (type === "archive.put") throw new BridgeError("timeout");
        return request(type, payload, options);
      };
      const listed = await storage.list();
      expect(listed).toContainEqual(record);
      expect(listed.find((area) => area.id === id)?.status).toBe(
        status === "ready" ? "error" : "verifying",
      );
    },
  );

  it("drops a removed area and ignores stale font checks without recreating it", async () => {
    const { storage, fake, record } = await downloadedArea();
    fake.ready.delete(PACKAGE_ID);
    const request = fake.client.request;
    fake.client.request = (type, payload, options) => {
      if (type === "archive.put") fake.records.delete(PACKAGE_ID);
      return request(type, payload, options);
    };
    expect(await storage.list()).toEqual([]);
    await storage.put({ ...record, status: "error" }, record.updatedAt);
    expect(fake.records.has(PACKAGE_ID)).toBe(false);
  });

  it("returns a replacement instead of reporting damage found by a stale check", async () => {
    const { storage, fake, record } = await downloadedArea();
    fake.records.set(PACKAGE_ID, { ...record, status: "verifying", updatedAt: 1 });
    fake.ready.set(PACKAGE_ID, new Uint8Array(record.bytesTotal));
    const request = fake.client.request;
    fake.client.request = (type, payload, options) => {
      if (type === "archive.put") {
        fake.ready.set(PACKAGE_ID, buildValidPmtiles());
        fake.records.set(PACKAGE_ID, record);
      }
      return request(type, payload, options);
    };
    expect(await storage.get(PACKAGE_ID)).toEqual(record);
    expect(fake.records.get(PACKAGE_ID)).toEqual(record);
  });

  it("propagates invalid-data when the checked record is unchanged or the write is unconditional", async () => {
    const { storage, fake, record } = await downloadedArea();
    fake.ready.delete(PACKAGE_ID);
    const request = fake.client.request;
    const refusal = new NativeCommandError("invalid-data");
    fake.client.request = (type, payload, options) => {
      if (type === "archive.put") throw refusal;
      return request(type, payload, options);
    };
    await expect(storage.list()).rejects.toBe(refusal);
    await expect(storage.put(record)).rejects.toBe(refusal);
  });

  it("keeps a request made before the shell begins its handshake", async () => {
    const { client } = createFakeArchiveBridge();
    const waiting = waitForShellArchiveBridge(100);
    beginShellArchiveBridge();
    resolveShellArchiveBridge(client as BridgeClient);
    await expect(waiting).resolves.toBe(client);
  });

  it.each([0, 127])(
    "treats a failed archive index read at offset %i as an open failure",
    async (failedOffset) => {
      const { storage } = await downloadedArea();
      const resolver = createOfflinePackageResolver(storage, { tileSchema: "openmaptiles" });
      await resolver.refresh();
      const file = await storage.openReady(PACKAGE_ID);
      const read = file.read.bind(file);
      const close = vi.spyOn(file, "close");
      const reads = vi.spyOn(file, "read").mockImplementation(async (offset, length) => {
        if (offset === failedOffset) throw new Error("storage unavailable");
        return read(offset, length);
      });
      const open = vi.spyOn(storage, "openReady").mockResolvedValueOnce(file);
      const readers = [resolver.openReader(PACKAGE_ID), resolver.openReader(PACKAGE_ID)];
      for (const reader of readers)
        await expect(reader).rejects.toBeInstanceOf(OfflinePackageOpenError);
      expect(open).toHaveBeenCalledOnce();
      expect(reads.mock.calls.filter(([offset]) => offset === failedOffset)).toHaveLength(1);
      expect(close).toHaveBeenCalledOnce();
      const retry = await resolver.openReader(PACKAGE_ID);
      expect(await retry.tile(0, 0, 0)).toBeDefined();
      await resolver.close();
    },
  );

  it("shares concurrent reader opens and retries after a failed validation read", async () => {
    const { fake, storage, api, manifest } = await downloadedArea();
    const resolver = createOfflinePackageResolver(storage, { tileSchema: "openmaptiles" });
    await resolver.refresh();
    const open = vi.spyOn(storage, "openReady");
    const request = fake.client.request;
    fake.client.request = (type, payload, options) => {
      if (type === "archive.read") throw new BridgeError("timeout");
      return request(type, payload, options);
    };
    const readers = () =>
      Promise.all([resolver.openReader(PACKAGE_ID), resolver.openReader(PACKAGE_ID)]);
    await expect(readers()).rejects.toThrow("timeout");
    expect(open).toHaveBeenCalledTimes(1);
    expect(fake.records.get(PACKAGE_ID)?.status).toBe("ready");

    // Retrying through the download flow must also leave the ready file alone.
    await expect(downloadOfflinePackage(api, storage, manifest)).rejects.toThrow("timeout");
    expect(api.openArchive).toHaveBeenCalledTimes(1);
    expect(fake.records.get(PACKAGE_ID)?.status).toBe("ready");

    fake.client.request = request;
    open.mockClear();
    const [first, second] = await readers();
    expect(second).toBe(first);
    expect(open).toHaveBeenCalledTimes(1);
    await resolver.close();
  });

  it("reports damaged areas without trying to repair records on the bundled channel", async () => {
    const { fake, record } = await downloadedArea();
    const onCorrupt = vi.fn((id: string) => resolver.exclude(id));
    const storage = new NativeOfflinePackageStorage({
      readOnly: true,
      getClient: async () => fake.client,
      onCorrupt,
    });
    const resolver = createOfflinePackageResolver(storage, { tileSchema: "openmaptiles" });
    await resolver.refresh();
    expect(resolver.packageForCoordinate([0, 0])?.id).toBe(PACKAGE_ID);
    const requests = vi.spyOn(fake.client, "request");
    fake.ready.set(PACKAGE_ID, new Uint8Array(record.bytesTotal));
    await expect(resolver.openReader(PACKAGE_ID)).rejects.toThrow(ARCHIVE_CORRUPT_MESSAGE);
    expect(resolver.packageForCoordinate([0, 0])).toBeUndefined();
    expect(resolver.compatiblePackageIds()).toEqual([]);
    await expect(resolver.openReader(PACKAGE_ID)).rejects.toThrow("not ready");
    expect(requests.mock.calls.filter(([type]) => type === "archive.verify")).toHaveLength(1);
    fake.ready.delete(PACKAGE_ID);
    expect(await storage.list()).toMatchObject([{ status: "error" }]);
    expect(onCorrupt).toHaveBeenCalledWith(PACKAGE_ID);
    expect(requests.mock.calls.map(([type]) => type)).not.toContain("archive.put");
  });

  it("replaces a confirmed missing native archive on the first retry", async () => {
    const { fake, storage, api, manifest } = await downloadedArea();
    fake.ready.delete(PACKAGE_ID);
    expect((await downloadOfflinePackage(api, storage, manifest)).status).toBe("ready");
    expect(api.openArchive).toHaveBeenCalledTimes(2);
  });

  it.each(["archive.verify", "archive.put"] as const)(
    "retries recovery after a %s timeout without downloading the verified map again",
    async (command) => {
      const { fake, storage, api, manifest, record } = await downloadedArea();
      const verifying = { ...record, status: "verifying" as const, downloadedAt: undefined };
      fake.records.set(PACKAGE_ID, verifying);
      const request = fake.client.request;
      fake.client.request = (type, payload, options) => {
        if (type === command) {
          // A subsequent write would succeed, including an erroneous restart.
          fake.client.request = request;
          throw new BridgeError("timeout");
        }
        return request(type, payload, options);
      };
      const timeoutOnce = fake.client.request;
      expect(await storage.list()).toEqual([verifying]);
      fake.client.request = timeoutOnce;
      await expect(downloadOfflinePackage(api, storage, manifest)).rejects.toThrow("timeout");
      expect(fake.records.get(PACKAGE_ID)).toEqual(verifying);

      await expect(downloadOfflinePackage(api, storage, manifest)).resolves.toMatchObject({
        status: "ready",
      });
      expect(api.openArchive).toHaveBeenCalledTimes(1);
    },
  );

  it("recovers a native rename interrupted before the ready record was written", async () => {
    const { fake, storage, api, manifest, record } = await downloadedArea();
    fake.records.set(PACKAGE_ID, { ...record, status: "verifying", downloadedAt: undefined });
    await expect(downloadOfflinePackage(api, storage, manifest)).resolves.toMatchObject({
      status: "ready",
    });
    expect(api.openArchive).toHaveBeenCalledTimes(1);
    expect(fake.records.get(PACKAGE_ID)?.status).toBe("ready");
  });

  it("reuses a native archive after a failed ready write without hashing it over the bridge", async () => {
    const { fake, storage, api, manifest, bytes } = nativeDownload();
    const put = storage.put.bind(storage);
    const writes = vi.spyOn(storage, "put").mockImplementation(async (record) => {
      if (record.status === "ready") throw new BridgeError("timeout");
      await put(record);
    });
    await expect(downloadOfflinePackage(api, storage, manifest)).rejects.toThrow("timeout");
    writes.mockRestore();
    const failed = await storage.get(PACKAGE_ID);
    expect(failed).toMatchObject({ status: "error", downloadedAt: expect.any(Number) });

    const open = vi.spyOn(storage, "openReady");
    const requests = vi.spyOn(fake.client, "request");
    const onProgress = vi.fn();
    const result = await downloadOfflinePackage(api, storage, manifest, { onProgress });
    expect(result).toMatchObject({ status: "ready", downloadedAt: failed?.downloadedAt });
    expect(onProgress).toHaveBeenCalledBefore(open);
    expect(onProgress).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ status: "verifying", speedBytesPerSecond: 0 }),
    );
    expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ status: "ready" }));
    expect(requests.mock.calls.filter(([type]) => type === "archive.verify")).toHaveLength(1);
    expect(requests).not.toHaveBeenCalledWith(
      "archive.read",
      expect.objectContaining({ offset: 0, length: bytes.byteLength }),
    );
    expect(api.openArchive).toHaveBeenCalledOnce();
  });

  it("checks the finalized bytes before recovering a verifying record on startup", async () => {
    const { fake, storage, record } = await downloadedArea();
    fake.records.set(PACKAGE_ID, { ...record, status: "verifying", downloadedAt: undefined });
    fake.ready.set(PACKAGE_ID, new Uint8Array(record.bytesTotal));
    expect(await storage.list()).toMatchObject([
      { status: "error", lastError: { code: "ARCHIVE_CORRUPT" } },
    ]);
  });

  it("propagates a glyph probe timeout instead of reporting missing assets", async () => {
    const { client } = createFakeArchiveBridge();
    (globalThis as Record<string, unknown>)[CHANNEL_GLOBAL] = { nonce: "shell-nonce" };
    resolveShellArchiveBridge(client as BridgeClient);
    vi.spyOn(client, "request").mockRejectedValueOnce(new BridgeError("timeout"));
    await expect(hasOfflineGlyphAssets(makeManifest(buildValidPmtiles()))).rejects.toThrow(
      "timeout",
    );
  });

  it("selects NativeOfflinePackageStorage inside the installed shell only", () => {
    resetOfflinePackageStorageForTests();
    expect(createOfflinePackageStorage()).not.toBeInstanceOf(NativeOfflinePackageStorage);

    resetOfflinePackageStorageForTests();
    (globalThis as Record<string, unknown>)[CHANNEL_GLOBAL] = { nonce: "shell-nonce" };
    expect(createOfflinePackageStorage()).toBeInstanceOf(NativeOfflinePackageStorage);
  });

  it("downloads through packageDownload.ts, reads tiles across chunks, and excludes corrupt archives", async () => {
    const fake = createFakeArchiveBridge();
    // Payload larger than one 24 KiB chunk so chunked append and read are both exercised.
    const tilePayload = new Uint8Array(30_000).fill(0x2a);
    const archiveBytes = buildValidPmtiles(tilePayload);
    const manifest = makeManifest(archiveBytes);
    const changed: string[] = [];
    const storage = new NativeOfflinePackageStorage({
      getClient: async () => fake.client,
      onCorrupt: (id) => changed.push(id),
    });

    const api = {
      openArchive: vi.fn(
        async () =>
          new Response(archiveBytes.slice().buffer, {
            status: 200,
            headers: { etag: manifest.archive.etag },
          }),
      ),
    } as unknown as OfflinePackageApi;

    const record = await downloadOfflinePackage(api, storage, manifest, { name: "Test Area" });
    expect(record.status).toBe("ready");
    expect(fake.ready.get(PACKAGE_ID)?.byteLength).toBe(archiveBytes.byteLength);

    // Read tile back via resolver + protocol
    const resolver = createOfflinePackageResolver(storage, { tileSchema: "openmaptiles" });
    await resolver.refresh();
    const reader = await resolver.openReader(PACKAGE_ID);
    const tile = await reader.tile(0, 0, 0);
    expect(tile).toEqual(tilePayload);
    await resolver.close();

    // Simulate a bit-flip on disk after finalize -> openReady rejects, marks error, and notifies
    const readyBytes = fake.ready.get(PACKAGE_ID);
    if (!readyBytes) throw new Error("expected finalized archive bytes");
    const flipped = readyBytes.slice();
    flipped[flipped.byteLength - 1] = (flipped[flipped.byteLength - 1] ?? 0) ^ 0xff;
    fake.ready.set(PACKAGE_ID, flipped);

    await expect(storage.openReady(PACKAGE_ID)).rejects.toThrow(ARCHIVE_CORRUPT_MESSAGE);
    const updated = await storage.get(PACKAGE_ID);
    expect(updated?.status).toBe("error");
    expect(updated?.lastError).toEqual({
      code: "ARCHIVE_CORRUPT",
      message: ARCHIVE_CORRUPT_MESSAGE,
    });
    expect(changed).toContain(PACKAGE_ID);
    expect(fake.ready.has(PACKAGE_ID)).toBe(false);

    // Truncated ready archive detected immediately on list()
    fake.records.set(PACKAGE_ID, { ...record, status: "ready", lastError: undefined });
    fake.ready.set(PACKAGE_ID, archiveBytes.slice(0, 64));
    const listed = await storage.list();
    expect(listed[0]).toMatchObject({
      status: "error",
      lastError: { code: "ARCHIVE_CORRUPT" },
    });
  });

  it("stops a native font download on pause without saving a completion marker", async () => {
    const fake = createFakeArchiveBridge();
    (globalThis as Record<string, unknown>)[CHANNEL_GLOBAL] = { nonce: "shell-nonce" };
    beginShellArchiveBridge();
    resolveShellArchiveBridge(fake.client as BridgeClient);
    const manifest = makeManifest(buildValidPmtiles());
    const controller = new AbortController();
    let activeSignal: AbortSignal | undefined;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      if (input.includes("catalog.json")) return Response.json({ Metropolis: ["0-255"] });
      if (input.includes("0-255.pbf")) {
        activeSignal = init?.signal ?? undefined;
        controller.abort();
      }
      return new Response("ok");
    });
    const style = {
      sources: { openmaptiles: {} },
      glyphs: "/fonts/{fontstack}/{range}.pbf",
      sprite: "/styles/sprite",
      layers: [{ layout: { "text-font": ["Metropolis"] } }],
    };
    await expect(
      validateOfflineStyleAssets(
        manifest,
        { light: style, dark: style },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(activeSignal).toBe(controller.signal);
    expect(await hasOfflineGlyphAssets(manifest)).toBe(false);
  });

  it("stores glyphs and script font-faces natively in the shell without Cache Storage and serves them via pmtiles://", async () => {
    const fake = createFakeArchiveBridge();
    (globalThis as Record<string, unknown>)[CHANNEL_GLOBAL] = { nonce: "shell-nonce" };
    beginShellArchiveBridge();
    resolveShellArchiveBridge(fake.client as BridgeClient);
    // Explicitly remove Cache Storage to prove the shell path never depends on it.
    vi.stubGlobal("caches", undefined);

    const glyphBytes = new Uint8Array([1, 2, 3, 4, 5]);
    const fontBytes = new Uint8Array([9, 8, 7, 6]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("catalog.json")) {
          return new Response(JSON.stringify({ "Noto Sans Regular": ["0-255"] }), { status: 200 });
        }
        if (url.includes("0-255.pbf")) {
          return new Response(glyphBytes.slice().buffer, { status: 200 });
        }
        if (url.includes("NotoSansTifinagh-Regular.woff2")) {
          return new Response(fontBytes.slice().buffer, { status: 200 });
        }
        return new Response("ok", { status: 200 });
      }),
    );

    const archiveBytes = buildValidPmtiles();
    const manifest = makeManifest(archiveBytes);
    const configuredStyle = {
      version: 8,
      sources: { openmaptiles: { type: "vector", url: "https://tiles.example/planet" } },
      glyphs: "https://tiles.example/fonts/{fontstack}/{range}.pbf",
      sprite: "https://maps.example/styles/sprite",
      "font-faces": {
        "Noto Sans Regular": [
          {
            url: "https://maps.example/fonts/scripts/NotoSansTifinagh-Regular.woff2?v=2.006",
            "unicode-range": ["U+2D30-2D7F"],
          },
        ],
      },
      layers: [{ id: "label", type: "symbol", layout: { "text-font": ["Noto Sans Regular"] } }],
    };

    expect(await hasOfflineGlyphAssets(manifest)).toBe(false);
    await validateOfflineStyleAssets(manifest, { light: configuredStyle, dark: configuredStyle });
    expect(await hasOfflineGlyphAssets(manifest)).toBe(true);

    // A second area can fail sprite validation while the first still uses these glyphs.
    vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
    await expect(
      validateOfflineStyleAssets(manifest, { light: configuredStyle, dark: configuredStyle }),
    ).rejects.toThrow("offline");
    expect(await hasOfflineGlyphAssets(manifest)).toBe(true);

    // Style uses native pmtiles:// glyph and font URLs
    const offlineStyle = resolveOfflinePackageStyle(configuredStyle, [
      { packageId: PACKAGE_ID, manifest },
    ]) as { glyphs: string; "font-faces": Record<string, Array<{ url: string }>> };
    expect(offlineStyle.glyphs).toBe("pmtiles://glyph/glyphs-v1/{fontstack}/{range}.pbf");
    const fontUrl = offlineStyle["font-faces"]["Noto Sans Regular"]?.[0]?.url;
    expect(fontUrl).toBe(
      `pmtiles://font/glyphs-v1/${nativeGlyphAssetKey("font", "/fonts/scripts/NotoSansTifinagh-Regular.woff2?v=2.006")}`,
    );

    // Protocol serves both glyph PBFs and script WOFF2s from native storage
    const addProtocol = vi.fn();
    const resolver = createOfflinePackageResolver(
      new NativeOfflinePackageStorage({ getClient: async () => fake.client }),
      { tileSchema: "openmaptiles" },
    );
    registerOfflinePmtilesProtocol({ addProtocol }, resolver);
    const handler = addProtocol.mock.calls[0]?.[1] as (params: {
      url: string;
    }) => Promise<{ data: ArrayBuffer }>;

    const servedGlyph = await handler({
      url: "pmtiles://glyph/glyphs-v1/Noto Sans Regular/0-255.pbf",
    });
    expect(new Uint8Array(servedGlyph.data)).toEqual(glyphBytes);

    if (!fontUrl) throw new Error("expected rewritten font url");
    const servedFont = await handler({ url: fontUrl });
    expect(new Uint8Array(servedFont.data)).toEqual(fontBytes);

    // Deleting the last package using this glyph version cleans up native glyph storage
    await deleteOfflineGlyphCacheIfUnused(manifest, []);
    expect(await hasOfflineGlyphAssets(manifest)).toBe(false);
  });

  it("emits offline-package-changed event on default onCorrupt handler", async () => {
    const fake = createFakeArchiveBridge();
    const archiveBytes = buildValidPmtiles();
    const manifest = makeManifest(archiveBytes);
    const storage = new NativeOfflinePackageStorage({ getClient: async () => fake.client });
    await storage.put({
      id: PACKAGE_ID,
      name: "Area",
      manifest,
      status: "ready",
      bytesReceived: archiveBytes.byteLength,
      bytesTotal: archiveBytes.byteLength,
      verifiedPrefixBytes: archiveBytes.byteLength,
      createdAt: 1,
      updatedAt: 1,
    });
    const events: string[] = [];
    const listener = (event: Event) =>
      events.push((event as CustomEvent<{ packageId: string }>).detail.packageId);
    window.addEventListener(OFFLINE_PACKAGE_CHANGED_EVENT, listener);
    try {
      await expect(storage.openReady(PACKAGE_ID)).rejects.toThrow();
      expect(events).toEqual([PACKAGE_ID]);
    } finally {
      window.removeEventListener(OFFLINE_PACKAGE_CHANGED_EVENT, listener);
    }
  });
});
