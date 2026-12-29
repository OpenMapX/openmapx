import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { findCategoryPlaces } from "../offlineSearch/categoryPlaces";
import { downloadedAreas, mapTile } from "../offlineSearch/mapTile.fixtures";
import { OfflineNameIndex } from "../offlineSearch/nameIndex";
import { LocalPmtilesReader, validateLocalPmtilesArchive } from "./pmtilesReader";
import type { OfflineArchiveFile } from "./types";

type Entry = { tileId: number; offset: number; length: number; runLength: number };

const expected = {
  bounds: { west: -1, south: -1, east: 1, north: 1 },
  minZoom: 0,
  maxZoom: 0,
};

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  do {
    let byte = remaining % 128;
    remaining = Math.floor(remaining / 128);
    if (remaining > 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0);
  return Buffer.from(bytes);
}

function encodeDirectory(entries: readonly Entry[]): Uint8Array {
  const parts = [varint(entries.length)];
  let previousTileId = 0;
  for (const entry of entries) {
    parts.push(varint(entry.tileId - previousTileId));
    previousTileId = entry.tileId;
  }
  for (const entry of entries) parts.push(varint(entry.runLength));
  for (const entry of entries) parts.push(varint(entry.length));
  let nextOffset = 0;
  entries.forEach((entry, index) => {
    parts.push(varint(index > 0 && entry.offset === nextOffset ? 0 : entry.offset + 1));
    nextOffset = entry.offset + entry.length;
  });
  return gzipSync(Buffer.concat(parts));
}

function archiveFile(bytes: Uint8Array): OfflineArchiveFile {
  return {
    size: async () => bytes.byteLength,
    read: async (offset, length) => bytes.slice(offset, offset + length),
    append: async () => {},
    truncate: async () => {},
    flush: async () => {},
    close: async () => {},
  };
}

function fixture(
  options: {
    metadata?: Record<string, unknown>;
    rootEntries?: Entry[];
    rootBytes?: Uint8Array;
    leafEntries?: Entry[];
    leafBytes?: Uint8Array;
    tileData?: Uint8Array;
    tileCompression?: 1 | 2;
    minZoom?: number;
    maxZoom?: number;
    counts?: { addressedTiles: number; tileEntries: number; tileContents: number };
  } = {},
): OfflineArchiveFile {
  const tileData =
    options.tileData ?? new Uint8Array(gzipSync(Buffer.from([0x1a, 0x00, 0x22, 0x00])));
  const leafBytes =
    options.leafBytes ?? (options.leafEntries ? encodeDirectory(options.leafEntries) : undefined);
  const defaultRootEntries: Entry[] = leafBytes
    ? [{ tileId: 0, offset: 0, length: leafBytes.byteLength, runLength: 0 }]
    : [{ tileId: 0, offset: 0, length: tileData.byteLength, runLength: 1 }];
  const rootEntries = options.rootEntries ?? defaultRootEntries;
  const rootBytes = options.rootBytes ?? encodeDirectory(rootEntries);
  const metadataBytes = gzipSync(
    Buffer.from(JSON.stringify(options.metadata ?? { name: "OpenMapX", minzoom: 0 })),
  );
  const leaves = leafBytes ?? new Uint8Array();
  const headerLength = 127;
  const rootOffset = headerLength;
  const metadataOffset = rootOffset + rootBytes.byteLength;
  const leafOffset = metadataOffset + metadataBytes.byteLength;
  const tileDataOffset = leafOffset + leaves.byteLength;
  const bytes = new Uint8Array(tileDataOffset + tileData.byteLength);
  bytes.set(new TextEncoder().encode("PMTiles"), 0);
  const view = new DataView(bytes.buffer);
  view.setUint8(7, 3);
  view.setBigUint64(8, BigInt(rootOffset), true);
  view.setBigUint64(16, BigInt(rootBytes.byteLength), true);
  view.setBigUint64(24, BigInt(metadataOffset), true);
  view.setBigUint64(32, BigInt(metadataBytes.byteLength), true);
  view.setBigUint64(40, BigInt(leafOffset), true);
  view.setBigUint64(48, BigInt(leaves.byteLength), true);
  view.setBigUint64(56, BigInt(tileDataOffset), true);
  view.setBigUint64(64, BigInt(tileData.byteLength), true);
  const tileEntries = [
    ...rootEntries.filter((entry) => entry.runLength > 0),
    ...(options.leafEntries ?? []).filter((entry) => entry.runLength > 0),
  ];
  const counts = options.counts ?? {
    addressedTiles: tileEntries.reduce((total, entry) => total + entry.runLength, 0),
    tileEntries: tileEntries.length,
    tileContents: new Set(tileEntries.map((entry) => `${entry.offset}:${entry.length}`)).size,
  };
  view.setBigUint64(72, BigInt(counts.addressedTiles), true);
  view.setBigUint64(80, BigInt(counts.tileEntries), true);
  view.setBigUint64(88, BigInt(counts.tileContents), true);
  view.setUint8(96, 1);
  view.setUint8(97, 2);
  view.setUint8(98, options.tileCompression ?? 2);
  view.setUint8(99, 1);
  view.setUint8(100, options.minZoom ?? expected.minZoom);
  view.setUint8(101, options.maxZoom ?? expected.maxZoom);
  view.setInt32(102, expected.bounds.west * 10_000_000, true);
  view.setInt32(106, expected.bounds.south * 10_000_000, true);
  view.setInt32(110, expected.bounds.east * 10_000_000, true);
  view.setInt32(114, expected.bounds.north * 10_000_000, true);
  bytes.set(rootBytes, rootOffset);
  bytes.set(metadataBytes, metadataOffset);
  bytes.set(leaves, leafOffset);
  bytes.set(tileData, tileDataOffset);
  return archiveFile(bytes);
}

async function failure(task: () => Promise<unknown>): Promise<Error> {
  try {
    await task();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected task to fail");
}

describe("LocalPmtilesReader", () => {
  it.each(["header", "root", "leaf"] as const)(
    "shares an in-flight %s read and retries it on the next request after a storage failure",
    async (part) => {
      const tileData = new Uint8Array([0x1a, 0x00]);
      const file = fixture({
        tileData,
        tileCompression: 1,
        leafEntries: [{ tileId: 0, offset: 0, length: tileData.byteLength, runLength: 1 }],
      });
      const { read } = file;
      const header = new DataView((await read(0, 127)).buffer);
      const offsets = {
        header: 0,
        root: Number(header.getBigUint64(8, true)),
        leaf: Number(header.getBigUint64(40, true)),
      };
      const target = offsets[part];
      const reads: number[] = [];
      file.read = async (offset, length) => {
        const fail = offset === target && !reads.includes(offset);
        reads.push(offset);
        if (fail) throw new Error("storage interrupted");
        return read(offset, length);
      };

      const reader = new LocalPmtilesReader(file);
      const tile = () => reader.tile(0, 0, 0);
      const errors = await Promise.all([failure(tile), failure(tile)]);
      expect(errors.map((error) => error.message)).toEqual([
        "storage interrupted",
        "storage interrupted",
      ]);
      expect(await tile()).toEqual(tileData);
      expect(await tile()).toEqual(tileData);
      for (const offset of Object.values(offsets)) {
        expect(reads.filter((start) => start === offset)).toHaveLength(offset === target ? 2 : 1);
      }
    },
  );

  it("decodes metadata using the header's PMTiles internal compression", async () => {
    const reader = new LocalPmtilesReader(fixture({ metadata: { name: "OpenMapX", minzoom: 0 } }));

    expect(await reader.metadata()).toEqual({ name: "OpenMapX", minzoom: 0 });
  });

  it("validates a direct root and representative compressed tile", async () => {
    expect(await validateLocalPmtilesArchive(fixture(), expected)).toMatchObject({
      addressedTiles: 1,
      tileEntries: 1,
      tileContents: 1,
    });
  });

  it("checks the file again after a tile failure even when its header is cached", async () => {
    const file = fixture();
    const reader = new LocalPmtilesReader(file);
    await reader.tile(0, 0, 0);
    const { read } = file;
    file.read = async () => {
      throw new Error("storage unavailable");
    };
    await expect(reader.tile(0, 0, 0)).rejects.toThrow("storage unavailable");
    expect(await reader.canReadHeader()).toBe(false);
    file.read = read;
    expect(await reader.canReadHeader()).toBe(true);
    expect(await reader.tile(0, 0, 0)).toBeDefined();
  });

  it("validates referenced leaf directories", async () => {
    const tileData = new Uint8Array(gzipSync(Buffer.from([0x1a, 0x00])));
    expect(
      await validateLocalPmtilesArchive(
        fixture({
          tileData,
          leafEntries: [{ tileId: 0, offset: 0, length: tileData.byteLength, runLength: 1 }],
        }),
        expected,
      ),
    ).toBeDefined();
  });

  it("rejects a malformed root directory", async () => {
    const error = await failure(() =>
      validateLocalPmtilesArchive(fixture({ rootBytes: gzipSync(Buffer.from([1])) }), expected),
    );
    expect(error.message.toLowerCase()).toContain("directory");
  });

  it("rejects a leaf range outside the declared leaf section", async () => {
    const leafEntries = [{ tileId: 0, offset: 0, length: 4, runLength: 1 }];
    const leafBytes = encodeDirectory(leafEntries);
    const error = await failure(() =>
      validateLocalPmtilesArchive(
        fixture({
          leafBytes,
          leafEntries,
          rootEntries: [{ tileId: 0, offset: 0, length: leafBytes.byteLength + 1, runLength: 0 }],
          counts: { addressedTiles: 1, tileEntries: 1, tileContents: 1 },
        }),
        expected,
      ),
    );
    expect(error.message.toLowerCase()).toContain("leaf");
  });

  it("rejects a malformed referenced leaf directory", async () => {
    const malformedLeaf = gzipSync(Buffer.from([1]));
    const error = await failure(() =>
      validateLocalPmtilesArchive(
        fixture({
          leafBytes: malformedLeaf,
          counts: { addressedTiles: 1, tileEntries: 1, tileContents: 1 },
        }),
        expected,
      ),
    );
    expect(error.message.toLowerCase()).toContain("directory");
  });

  it("rejects a tile entry outside the declared tile-data section", async () => {
    const tileData = new Uint8Array([1]);
    const error = await failure(() =>
      validateLocalPmtilesArchive(
        fixture({
          tileData,
          tileCompression: 1,
          rootEntries: [{ tileId: 0, offset: 0, length: 2, runLength: 1 }],
        }),
        expected,
      ),
    );
    expect(error.message.toLowerCase()).toContain("tile data");
  });

  it("rejects corrupt representative gzip tile data", async () => {
    const error = await failure(() =>
      validateLocalPmtilesArchive(
        fixture({ tileData: new Uint8Array([0x1f, 0x8b, 0x00]) }),
        expected,
      ),
    );
    expect(Boolean(error)).toBe(true);
  });

  it("reconciles semantic directory counts with the header", async () => {
    const error = await failure(() =>
      validateLocalPmtilesArchive(
        fixture({ counts: { addressedTiles: 2, tileEntries: 2, tileContents: 1 } }),
        expected,
      ),
    );
    expect(error.message.toLowerCase()).toContain("tile counts");
  });

  it("rejects tile entries below the declared minimum zoom", async () => {
    const zoomOne = { ...expected, minZoom: 1, maxZoom: 1 };
    const error = await failure(() =>
      validateLocalPmtilesArchive(fixture({ minZoom: 1, maxZoom: 1 }), zoomOne),
    );

    expect(error.message.toLowerCase()).toContain("zoom range");
  });

  it("rejects a directory with no tiles at the declared minimum zoom", async () => {
    const throughZoomOne = { ...expected, maxZoom: 1 };
    const tileData = new Uint8Array(gzipSync(Buffer.from([0x1a, 0x00])));
    const error = await failure(() =>
      validateLocalPmtilesArchive(
        fixture({
          maxZoom: 1,
          tileData,
          rootEntries: [{ tileId: 1, offset: 0, length: tileData.byteLength, runLength: 1 }],
        }),
        throughZoomOne,
      ),
    );

    expect(error.message.toLowerCase()).toContain("minimum zoom");
  });

  it("rejects a directory with no tiles at the declared maximum zoom", async () => {
    const throughZoomOne = { ...expected, maxZoom: 1 };
    const error = await failure(() =>
      validateLocalPmtilesArchive(fixture({ maxZoom: 1 }), throughZoomOne),
    );

    expect(error.message.toLowerCase()).toContain("maximum zoom");
  });

  it("resolves runs, gaps, and multi-leaf directories identically to a linear scan", async () => {
    // Zoom 4 has 16x16 = 256 tiles starting at tileId = (4^4 - 1)/3 = 85.
    const z = 4;
    const base = (4 ** z - 1) / 3;
    const payloads = Array.from({ length: 8 }, (_, i) => new Uint8Array([0x10 + i, 0xaa, i]));
    const tileData = new Uint8Array(payloads.reduce((sum, p) => sum + p.byteLength, 0));
    const offsets: number[] = [];
    let cursor = 0;
    for (const p of payloads) {
      offsets.push(cursor);
      tileData.set(p, cursor);
      cursor += p.byteLength;
    }

    // Leaf 1 covers tileIds [base + 2 .. base + 20) with runs and gaps.
    const leaf1Entries: Entry[] = [
      { tileId: base + 2, offset: offsets[0] as number, length: 3, runLength: 1 },
      { tileId: base + 5, offset: offsets[1] as number, length: 3, runLength: 3 }, // covers +5, +6, +7
      { tileId: base + 12, offset: offsets[2] as number, length: 3, runLength: 2 }, // covers +12, +13
    ];
    // Leaf 2 covers tileIds [base + 40 .. ) as the last root entry.
    const leaf2Entries: Entry[] = [
      { tileId: base + 40, offset: offsets[4] as number, length: 3, runLength: 4 }, // covers +40..+43
      { tileId: base + 60, offset: offsets[5] as number, length: 3, runLength: 1 },
    ];
    const leaf1Bytes = encodeDirectory(leaf1Entries);
    const leaf2Bytes = encodeDirectory(leaf2Entries);
    const leafBytes = new Uint8Array(leaf1Bytes.byteLength + leaf2Bytes.byteLength);
    leafBytes.set(leaf1Bytes, 0);
    leafBytes.set(leaf2Bytes, leaf1Bytes.byteLength);

    // Root mixes leaf pointers (first & last) and a direct run entry in the middle.
    const rootDirectEntry: Entry = {
      tileId: base + 25,
      offset: offsets[3] as number,
      length: 3,
      runLength: 2,
    };
    const rootEntries: Entry[] = [
      { tileId: base + 2, offset: 0, length: leaf1Bytes.byteLength, runLength: 0 },
      rootDirectEntry, // covers +25, +26
      {
        tileId: base + 40,
        offset: leaf1Bytes.byteLength,
        length: leaf2Bytes.byteLength,
        runLength: 0,
      },
    ];

    const allTileEntries = [...leaf1Entries, rootDirectEntry, ...leaf2Entries];
    const reader = new LocalPmtilesReader(
      fixture({
        minZoom: z,
        maxZoom: z,
        tileCompression: 1,
        tileData,
        rootEntries,
        leafBytes,
        counts: {
          addressedTiles: allTileEntries.reduce((s, e) => s + e.runLength, 0),
          tileEntries: allTileEntries.length,
          tileContents: allTileEntries.length,
        },
      }),
    );

    // Map Hilbert tileId -> expected payload byte[0] via a simple linear scan oracle.
    const expectedFirstByte = (tileId: number): number | undefined => {
      for (const e of allTileEntries) {
        if (tileId >= e.tileId && tileId < e.tileId + e.runLength) {
          return tileData[e.offset];
        }
      }
      return undefined;
    };

    // Hilbert curve zxy -> tileId helper (matches PMTiles spec).
    const zxyToId = (x: number, y: number): number => {
      let cx = x;
      let cy = y;
      let d = 0;
      for (let s = 8; s > 0; s >>= 1) {
        const rx = (cx & s) > 0 ? 1 : 0;
        const ry = (cy & s) > 0 ? 1 : 0;
        d += s * s * ((3 * rx) ^ ry);
        if (ry === 0) {
          if (rx === 1) {
            cx = s - 1 - cx;
            cy = s - 1 - cy;
          }
          [cx, cy] = [cy, cx];
        }
      }
      return base + d;
    };

    // Exhaustively verify all 256 tiles at zoom 4: hits, run starts/middles/ends, gaps, below-first, above-last.
    let hits = 0;
    let misses = 0;
    for (let x = 0; x < 16; x++) {
      for (let y = 0; y < 16; y++) {
        const tileId = zxyToId(x, y);
        const expectedByte = expectedFirstByte(tileId);
        const actual = await reader.tile(z, x, y);
        if (expectedByte === undefined) {
          expect(actual).toBeUndefined();
          misses++;
        } else {
          expect(actual?.[0]).toBe(expectedByte);
          hits++;
        }
      }
    }
    expect(hits).toBe(13);
    expect(misses).toBe(256 - 13);
  });

  it("binary-searches a large 512-entry leaf directory accurately at every boundary", async () => {
    // Zoom 6 has 64x64 = 4096 tiles starting at tileId = (4^6 - 1)/3 = 1365.
    const z = 6;
    const base = (4 ** z - 1) / 3;
    const entryCount = 512;
    const tileData = new Uint8Array(entryCount * 2);
    const leafEntries: Entry[] = [];
    let tileId = base + 3; // leave gap before first entry
    for (let i = 0; i < entryCount; i++) {
      tileData[i * 2] = i & 0xff;
      tileData[i * 2 + 1] = (i >> 8) & 0xff;
      const runLength = i % 4 === 0 ? 3 : 1;
      leafEntries.push({ tileId, offset: i * 2, length: 2, runLength });
      tileId += runLength + (i % 2 === 0 ? 2 : 0);
    }
    const leafBytes = encodeDirectory(leafEntries);
    const firstLeafTileId = (leafEntries[0] as Entry).tileId;
    const reader = new LocalPmtilesReader(
      fixture({
        minZoom: z,
        maxZoom: z,
        tileCompression: 1,
        tileData,
        rootEntries: [
          { tileId: firstLeafTileId, offset: 0, length: leafBytes.byteLength, runLength: 0 },
        ],
        leafEntries,
        leafBytes,
      }),
    );

    const zxyToId = (x: number, y: number): number => {
      let cx = x;
      let cy = y;
      let d = 0;
      for (let s = 32; s > 0; s >>= 1) {
        const rx = (cx & s) > 0 ? 1 : 0;
        const ry = (cy & s) > 0 ? 1 : 0;
        d += s * s * ((3 * rx) ^ ry);
        if (ry === 0) {
          if (rx === 1) {
            cx = s - 1 - cx;
            cy = s - 1 - cy;
          }
          [cx, cy] = [cy, cx];
        }
      }
      return base + d;
    };

    const idToEntry = new Map<number, number>();
    for (let i = 0; i < leafEntries.length; i++) {
      const e = leafEntries[i] as Entry;
      for (let k = 0; k < e.runLength; k++) idToEntry.set(e.tileId + k, i);
    }

    // Verify a dense sweep covering before-first, every entry start/interior/end, gaps, and after-last.
    for (let x = 0; x < 64; x += 2) {
      for (let y = 0; y < 64; y += 2) {
        const id = zxyToId(x, y);
        const expectedIdx = idToEntry.get(id);
        const actual = await reader.tile(z, x, y);
        if (expectedIdx === undefined) {
          expect(actual).toBeUndefined();
        } else {
          expect(actual?.[0]).toBe(expectedIdx & 0xff);
          expect(actual?.[1]).toBe((expectedIdx >> 8) & 0xff);
        }
      }
    }
  });

  it("reports the first leaf failure while a later leaf read stays pending", async () => {
    const file = fixture({
      rootEntries: [
        { tileId: 0, offset: 0, length: 1, runLength: 0 },
        { tileId: 1, offset: 1, length: 1, runLength: 0 },
      ],
      leafBytes: new Uint8Array(2),
      counts: { addressedTiles: 2, tileEntries: 2, tileContents: 2 },
    });
    const reader = await LocalPmtilesReader.open(file);
    const { leafOffset } = await reader.header();
    const { read } = file;
    const reads: number[] = [];
    file.read = async (offset, length) => {
      reads.push(offset);
      if (offset === leafOffset) throw new Error("first leaf failed");
      if (offset === leafOffset + 1) return new Promise<Uint8Array>(() => {});
      return read(offset, length);
    };

    await expect(reader.validate()).rejects.toThrow("first leaf failed");
    expect(reads).toEqual([leafOffset, leafOffset + 1]);
  });

  it("validates multi-wave leaf directories and reports the earliest root-index error without dispatching later waves", async () => {
    const z = 6;
    const base = (4 ** z - 1) / 3;
    const leafCount = 20;
    const tilesPerLeaf = 4;
    const totalTiles = leafCount * tilesPerLeaf;
    const tileData = new Uint8Array(totalTiles * 2);
    for (let i = 0; i < totalTiles; i++) {
      tileData[i * 2] = 0x1a;
      tileData[i * 2 + 1] = i & 0xff;
    }

    const buildMultiLeaf = (badLeaves?: Map<number, Uint8Array>) => {
      const chunks: Uint8Array[] = [];
      const rootEntries: Entry[] = [];
      let leafOffset = 0;
      for (let l = 0; l < leafCount; l++) {
        const entries: Entry[] = [];
        for (let t = 0; t < tilesPerLeaf; t++) {
          const idx = l * tilesPerLeaf + t;
          entries.push({ tileId: base + idx, offset: idx * 2, length: 2, runLength: 1 });
        }
        const encoded = badLeaves?.get(l) ?? encodeDirectory(entries);
        rootEntries.push({
          tileId: base + l * tilesPerLeaf,
          offset: leafOffset,
          length: encoded.byteLength,
          runLength: 0,
        });
        chunks.push(encoded);
        leafOffset += encoded.byteLength;
      }
      const leafBytes = Buffer.concat(chunks);
      return fixture({
        minZoom: z,
        maxZoom: z,
        tileCompression: 1,
        tileData,
        rootEntries,
        leafBytes: new Uint8Array(leafBytes),
        counts: {
          addressedTiles: totalTiles,
          tileEntries: totalTiles,
          tileContents: totalTiles,
        },
      });
    };

    // Valid 20-leaf archive passes validation across two waves.
    const validFile = buildMultiLeaf();
    await expect(new LocalPmtilesReader(validFile).validate()).resolves.toBeUndefined();

    // When leaf 1 has an out-of-range tileId and leaf 5 has a nested directory pointer,
    // validation must deterministically throw leaf 1's error and skip wave 2 (leaves 16..19).
    const outOfRangeLeaf = encodeDirectory([
      { tileId: base, offset: 0, length: 2, runLength: 1 }, // < root[1].tileId (base + 4)
    ]);
    const nestedLeaf = encodeDirectory([
      { tileId: base + 5 * tilesPerLeaf, offset: 0, length: 2, runLength: 0 },
    ]);
    const failingFile = buildMultiLeaf(
      new Map([
        [1, outOfRangeLeaf],
        [5, nestedLeaf],
      ]),
    );
    const { read } = failingFile;
    const readOffsets: number[] = [];
    failingFile.read = async (offset, length) => {
      readOffsets.push(offset);
      return read(offset, length);
    };
    const error = await failure(() => new LocalPmtilesReader(failingFile).validate());
    expect(error.message).toBe("PMTiles leaf directory lies outside its root tile range");
    // Header + root + 16 wave-1 leaves = 18 reads; wave 2 (leaves 16..19) must not be dispatched.
    expect(readOffsets.length).toBe(18);
  });

  it("rejects directory trailing data, truncation, and varint overflow", async () => {
    const validEntry = encodeDirectory([{ tileId: 0, offset: 0, length: 2, runLength: 1 }]);
    // Truncated: enough bytes to pass the count check, but the varint never terminates.
    const truncated = gzipSync(Buffer.from([1, 0x80, 0x80, 0x80, 0x80]));
    expect(
      (
        await failure(() =>
          validateLocalPmtilesArchive(fixture({ rootBytes: truncated }), expected),
        )
      ).message,
    ).toBe("truncated PMTiles directory");

    // Trailing data: valid single-entry directory plus one extra byte.
    const trailing = gzipSync(Buffer.from([1, 0, 1, 2, 1, 0x99]));
    expect(
      (await failure(() => validateLocalPmtilesArchive(fixture({ rootBytes: trailing }), expected)))
        .message,
    ).toBe("PMTiles directory has trailing data");

    // Overflow: 9 continuation bytes exceed Number.MAX_SAFE_INTEGER.
    const overflow = gzipSync(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]));
    expect(
      (await failure(() => validateLocalPmtilesArchive(fixture({ rootBytes: overflow }), expected)))
        .message,
    ).toBe("PMTiles directory value is too large");
    expect(validEntry.byteLength).toBeGreaterThan(0);
  });
});

it("retries the second category tile after a shared leaf read fails once", async () => {
  const bbox = { west: -0.05, east: 0.05, south: 0.03, north: 0.05 };
  const { resolver, isStored } = downloadedAreas([{ id: "local", bbox, maxZoom: 1, layers: {} }]);
  const tileData = mapTile(
    { z: 1, x: 1, y: 0 },
    {
      poi: [
        {
          id: 11,
          tags: { class: "pharmacy", subclass: "pharmacy", name: "East" },
          at: [0.044, 0.044],
        },
      ],
    },
  );
  if (!tileData) throw new Error("Missing east tile");
  const file = fixture({
    maxZoom: 1,
    tileData,
    tileCompression: 1,
    leafEntries: [{ tileId: 4, offset: 0, length: tileData.length, runLength: 1 }],
  });
  const reader = await LocalPmtilesReader.open(file);
  const { leafOffset } = await reader.header();
  const { read } = file;
  let leafReads = 0;
  file.read = async (offset, length) => {
    if (offset === leafOffset && ++leafReads === 1) throw new Error("storage interrupted");
    return read(offset, length);
  };
  resolver.openReader = async () => reader;
  const tile = vi.spyOn(reader, "tile");
  const result = await findCategoryPlaces(new OfflineNameIndex(resolver, isStored), {
    category: "pharmacies",
    bbox,
    locale: "en",
    kindLabel: () => "",
  });
  expect(tile.mock.calls).toEqual([
    [1, 0, 0],
    [1, 1, 0],
    [1, 1, 0],
  ]);
  expect(leafReads).toBe(2);
  expect(result).toMatchObject({ areas: "some", places: [{ name: "East" }] });
});
