import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import {
  canonicalizeOfflinePackageRequest,
  type OfflinePackageSourceDescriptor,
} from "@openmapx/core";
import { assert, describe, expect, it } from "vitest";
import {
  extractPmtilesPackage,
  inspectPmtiles,
  openLocalPmtiles,
  readPmtilesTile,
  validatePmtilesPackage,
} from "./tile-pmtiles";

const source: OfflinePackageSourceDescriptor = {
  datasetId: "openmapx",
  datasetVersion: "fixture-2026-08-01",
  sourceMaxZoom: 1,
  sourceBounds: { west: 0, south: 0, east: 10, north: 10 },
  tileSchema: "openmaptiles",
  glyphsVersion: "openmapx-glyphs-v1",
  packageAlgorithmVersion: "pmtiles-area-v1",
  attribution: ["© OpenStreetMap contributors", "© OpenMapTiles"],
};

const largeSource: OfflinePackageSourceDescriptor = {
  ...source,
  datasetVersion: "large-fixture-2026-08-01",
  sourceMaxZoom: 14,
  sourceBounds: { west: 0, south: 0, east: 10, north: 10 },
};

function createMbtiles(path: string): void {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE tiles (
      zoom_level INTEGER NOT NULL,
      tile_column INTEGER NOT NULL,
      tile_row INTEGER NOT NULL,
      tile_data BLOB NOT NULL,
      PRIMARY KEY (zoom_level, tile_column, tile_row)
    );
  `);
  const metadata = db.prepare("INSERT INTO metadata (name, value) VALUES (?, ?)");
  metadata.run("format", "pbf");
  metadata.run("compression", "none");
  metadata.run("bounds", "0,0,10,10");
  metadata.run("minzoom", "1");
  metadata.run("maxzoom", "1");
  metadata.run("json", JSON.stringify({ vector_layers: [{ id: "transportation", fields: {} }] }));

  const tile = db.prepare(
    "INSERT INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (?, ?, ?, ?)",
  );
  // MBTiles stores TMS rows: XYZ y=0 is TMS y=1 at z=1, while XYZ y=1 is TMS y=0.
  tile.run(1, 1, 1, Buffer.from("inside-north"));
  tile.run(1, 1, 0, Buffer.from("inside-south"));
  tile.run(1, 0, 0, Buffer.from("outside-west"));
  db.close();
}

function createLargeMbtiles(path: string): void {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE tiles (
      zoom_level INTEGER NOT NULL,
      tile_column INTEGER NOT NULL,
      tile_row INTEGER NOT NULL,
      tile_data BLOB NOT NULL,
      PRIMARY KEY (zoom_level, tile_column, tile_row)
    );
  `);
  const metadata = db.prepare("INSERT INTO metadata (name, value) VALUES (?, ?)");
  metadata.run("format", "pbf");
  metadata.run("compression", "none");
  metadata.run("bounds", "0,0,10,10");
  metadata.run("minzoom", "14");
  metadata.run("maxzoom", "14");
  metadata.run("json", JSON.stringify({ vector_layers: [{ id: "transportation", fields: {} }] }));

  const tile = db.prepare(
    "INSERT INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (?, ?, ?, ?)",
  );
  // Create a deterministic sparse set within the package area. Sparse tile IDs
  // keep the directory from compressing into the direct-root fast path.
  db.exec("BEGIN");
  const coordinates = new Set<string>();
  for (let index = 0; index < 50_000; index++) {
    const cell = (index * 65_537) % (456 * 452);
    const x = 8192 + (cell % 456);
    const y = 7740 + Math.floor(cell / 456);
    coordinates.add(`${x}:${y}`);
  }
  coordinates.add("8192:7740");
  coordinates.add("8647:8191");
  for (const coordinate of coordinates) {
    const [x, y] = coordinate.split(":").map(Number);
    assert.isDefined(x);
    assert.isDefined(y);
    const tmsY = 2 ** 14 - 1 - y;
    const length = ((x * 31 + y * 17) % 31) + 1;
    tile.run(14, x, tmsY, Buffer.alloc(length, x % 256));
  }
  db.exec("COMMIT");
  db.close();
}

function request() {
  return canonicalizeOfflinePackageRequest(
    {
      bbox: source.sourceBounds,
      minZoom: 1,
      maxZoom: 4,
      provider: "openmapx",
    },
    source,
  );
}

function largeRequest() {
  return canonicalizeOfflinePackageRequest(
    {
      bbox: largeSource.sourceBounds,
      minZoom: 14,
      maxZoom: 14,
      provider: "openmapx",
    },
    largeSource,
  );
}

describe("direct MBTiles to PMTiles area extraction", () => {
  it("extracts requested tiles, preserves metadata, and clamps max zoom", async () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-pmtiles-"));
    try {
      const mbtiles = join(root, "source.mbtiles");
      const output = join(root, "area.pmtiles");
      createMbtiles(mbtiles);

      const result = await extractPmtilesPackage({
        sourceMbtilesPath: mbtiles,
        destinationPath: output,
        request: request(),
      });

      const local = openLocalPmtiles(output);
      try {
        expect(local.readCompressed(1, 1, 1)).toEqual(Buffer.from("inside-south"));
        expect(local.readCompressed(1, 0, 1)).toBeUndefined();
      } finally {
        local.close();
      }
      const subset = join(root, "subset.pmtiles");
      for (const [limit, reason] of [
        [{ maxPackageBytes: 1 }, /limit/],
        [{ sourceIdentity: "stale" }, /source changed/],
      ] as const) {
        await expect(
          extractPmtilesPackage({
            sourcePmtilesPath: output,
            destinationPath: subset,
            request: request(),
            ...limit,
          }),
        ).rejects.toThrow(reason);
      }
      await extractPmtilesPackage({
        sourcePmtilesPath: output,
        destinationPath: subset,
        request: request(),
      });
      expect(await readPmtilesTile(subset, 1, 1, 0)).toEqual(Buffer.from("inside-north"));
      expect(await readPmtilesTile(subset, 1, 1, 1)).toEqual(Buffer.from("inside-south"));
      expect(await readPmtilesTile(subset, 1, 0, 1)).toBeUndefined();
      expect(result.minZoom).toBe(1);
      expect(result.maxZoom).toBe(1);
      expect(result.bounds).toEqual(source.sourceBounds);
      expect(result.attribution).toEqual(source.attribution);
      expect(result.tileCount).toBe(2);
      const archive = readFileSync(output);
      const metadataOffset = Number(archive.readBigUInt64LE(24));
      expect(archive.readUInt8(97)).toBe(2);
      expect([...archive.subarray(metadataOffset, metadataOffset + 2)]).toEqual([0x1f, 0x8b]);
      expect(await readPmtilesTile(output, 1, 1, 0)).toEqual(Buffer.from("inside-north"));
      expect(await readPmtilesTile(output, 1, 1, 1)).toEqual(Buffer.from("inside-south"));
      expect(await readPmtilesTile(output, 1, 0, 0)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("produces deterministic bytes for repeated requests", async () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-pmtiles-"));
    try {
      const mbtiles = join(root, "source.mbtiles");
      const first = join(root, "first.pmtiles");
      const second = join(root, "second.pmtiles");
      createMbtiles(mbtiles);

      const firstResult = await extractPmtilesPackage({
        sourceMbtilesPath: mbtiles,
        destinationPath: first,
        request: request(),
      });
      const secondResult = await extractPmtilesPackage({
        sourceMbtilesPath: mbtiles,
        destinationPath: second,
        request: request(),
      });

      expect(firstResult.sha256).toBe(secondResult.sha256);
      expect(readFileSync(first)).toEqual(readFileSync(second));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("validates the published archive and reports measured bytes", async () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-pmtiles-"));
    try {
      const mbtiles = join(root, "source.mbtiles");
      const output = join(root, "area.pmtiles");
      createMbtiles(mbtiles);
      const result = await extractPmtilesPackage({
        sourceMbtilesPath: mbtiles,
        destinationPath: output,
        request: request(),
      });
      const inspected = await inspectPmtiles(output);
      const validated = await validatePmtilesPackage(output, {
        byteLength: result.byteLength,
        sha256: result.sha256,
        bounds: source.sourceBounds,
        minZoom: 1,
        maxZoom: 1,
      });

      expect(inspected.byteLength).toBe(statSync(output).size);
      expect(validated.etag).toBe(`sha256-${result.sha256}`);
      expect(result.sourceBytesRead).toBe(statSync(mbtiles).size);
      expect(result.destinationBytesWritten).toBe(result.byteLength);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not publish a final file when the source cannot be read", async () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-pmtiles-"));
    try {
      const output = join(root, "area.pmtiles");
      await expect(
        extractPmtilesPackage({
          sourceMbtilesPath: join(root, "missing.mbtiles"),
          destinationPath: output,
          request: request(),
        }),
      ).rejects.toThrow();
      expect(() => statSync(output)).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // The 50,000-row fixture must exceed PMTiles' 16 KiB compressed root
  // directory limit. SQLite setup can cross the global 15 s timeout when
  // the complete suite is concurrently exercising other disk-heavy tests.
  it("reads tiles through PMTiles leaf directories", async () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-pmtiles-"));
    try {
      const mbtiles = join(root, "source.mbtiles");
      const output = join(root, "large-area.pmtiles");
      createLargeMbtiles(mbtiles);

      await extractPmtilesPackage({
        sourceMbtilesPath: mbtiles,
        destinationPath: output,
        request: largeRequest(),
      });

      const bytes = readFileSync(output);
      expect(Number(bytes.readBigUInt64LE(48))).toBeGreaterThan(0);
      expect((await readPmtilesTile(output, 14, 8192, 7740))?.length).toBe(
        ((8192 * 31 + 7740 * 17) % 31) + 1,
      );
      expect((await readPmtilesTile(output, 14, 8647, 8191))?.length).toBe(
        ((8647 * 31 + 8191 * 17) % 31) + 1,
      );

      // Extract a sub-area directly from the multi-leaf PMTiles source:
      // verifies Hilbert-ordered metadata lookup, zero-spool streaming, and single-pass leaf reads.
      const subOutput = join(root, "sub-area.pmtiles");
      const subResult = await extractPmtilesPackage({
        sourcePmtilesPath: output,
        destinationPath: subOutput,
        request: largeRequest(),
      });
      expect(subResult.sha256).toBe((await inspectPmtiles(output)).sha256);
      expect(readFileSync(subOutput)).toEqual(bytes);
      expect(subResult.temporaryBytesPeak).toBe(subResult.byteLength);
      // Source bytes read must stay close to the archive size (no leaf-cache thrashing).
      expect(subResult.sourceBytesRead).toBeLessThanOrEqual(bytes.length);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("extracts high-zoom (z > 15) tiles and > 1 MiB payloads across MBTiles and PMTiles", async () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-pmtiles-"));
    try {
      const mbtiles = join(root, "z16.mbtiles");
      const firstOutput = join(root, "z16.pmtiles");
      const secondOutput = join(root, "z16-copy.pmtiles");
      const z16Bounds = { west: 0, south: 0, east: 0.02, north: 0.02 };
      const z16Source: OfflinePackageSourceDescriptor = {
        ...source,
        datasetVersion: "z16-fixture",
        sourceMaxZoom: 16,
        sourceBounds: z16Bounds,
      };
      const z16Req = canonicalizeOfflinePackageRequest(
        { bbox: z16Bounds, minZoom: 16, maxZoom: 16, provider: "openmapx" },
        z16Source,
      );

      const db = new DatabaseSync(mbtiles);
      db.exec(`
        CREATE TABLE metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE tiles (
          zoom_level INTEGER NOT NULL,
          tile_column INTEGER NOT NULL,
          tile_row INTEGER NOT NULL,
          tile_data BLOB NOT NULL,
          PRIMARY KEY (zoom_level, tile_column, tile_row)
        );
      `);
      const meta = db.prepare("INSERT INTO metadata (name, value) VALUES (?, ?)");
      meta.run("format", "pbf");
      meta.run("compression", "none");
      meta.run("bounds", "0,0,0.02,0.02");
      meta.run("minzoom", "16");
      meta.run("maxzoom", "16");
      meta.run("json", JSON.stringify({ vector_layers: [{ id: "roads", fields: {} }] }));
      const insert = db.prepare(
        "INSERT INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (?, ?, ?, ?)",
      );
      const largePayload = Buffer.alloc(1_200_000, 0x41);
      const smallPayload = Buffer.from("z16-tile-payload");
      const tileCount = 2 ** 16;
      // x=32768, y=32767 and x=32770, y=32765 fall inside [0, 0.02] x [0, 0.02] at z=16.
      insert.run(16, 32768, tileCount - 1 - 32767, largePayload);
      insert.run(16, 32770, tileCount - 1 - 32765, smallPayload);
      db.close();

      const fromMbtiles = await extractPmtilesPackage({
        sourceMbtilesPath: mbtiles,
        destinationPath: firstOutput,
        request: z16Req,
      });
      const fromPmtiles = await extractPmtilesPackage({
        sourcePmtilesPath: firstOutput,
        destinationPath: secondOutput,
        request: z16Req,
      });

      expect(fromMbtiles.tileCount).toBe(2);
      expect(fromPmtiles.sha256).toBe(fromMbtiles.sha256);
      expect(readFileSync(secondOutput)).toEqual(readFileSync(firstOutput));
      expect(await readPmtilesTile(secondOutput, 16, 32768, 32767)).toEqual(largePayload);
      expect(await readPmtilesTile(secondOutput, 16, 32770, 32765)).toEqual(smallPayload);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects mixed tile compression when streaming from a PMTiles source without publishing output", async () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-pmtiles-"));
    try {
      const mbtiles = join(root, "source.mbtiles");
      const validPmtiles = join(root, "valid.pmtiles");
      const tamperedPmtiles = join(root, "tampered.pmtiles");
      const output = join(root, "out.pmtiles");
      createMbtiles(mbtiles);
      await extractPmtilesPackage({
        sourceMbtilesPath: mbtiles,
        destinationPath: validPmtiles,
        request: request(),
      });
      // Tamper the first tile payload's magic bytes to gzip (0x1f 0x8b) while header declares none.
      const tampered = Buffer.from(readFileSync(validPmtiles));
      const tileDataOffset = Number(tampered.readBigUInt64LE(56));
      tampered[tileDataOffset] = 0x1f;
      tampered[tileDataOffset + 1] = 0x8b;
      const { writeFileSync } = await import("node:fs");
      writeFileSync(tamperedPmtiles, tampered);

      await expect(
        extractPmtilesPackage({
          sourcePmtilesPath: tamperedPmtiles,
          destinationPath: output,
          request: request(),
        }),
      ).rejects.toThrow("MBTiles contains mixed tile compression");
      expect(() => statSync(output)).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("bounds decoded leaf cache count and aggregate entry budget during sparse multi-leaf reads", () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-pmtiles-"));
    try {
      const writeVarint = (out: number[], value: bigint): void => {
        let remaining = value;
        do {
          let byte = Number(remaining & 0x7fn);
          remaining >>= 7n;
          if (remaining > 0n) byte |= 0x80;
          out.push(byte);
        } while (remaining > 0n);
      };
      const encodeSyntheticDir = (
        entries: Array<{ tileId: bigint; offset: bigint; length: number; runLength: number }>,
      ): Buffer => {
        const bytes: number[] = [];
        writeVarint(bytes, BigInt(entries.length));
        let prevId = 0n;
        for (const e of entries) {
          writeVarint(bytes, e.tileId - prevId);
          prevId = e.tileId;
        }
        for (const e of entries) writeVarint(bytes, BigInt(e.runLength));
        for (const e of entries) writeVarint(bytes, BigInt(e.length));
        let nextOffset = 0n;
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i];
          if (!e) continue;
          writeVarint(bytes, i > 0 && e.offset === nextOffset ? 0n : e.offset + 1n);
          nextOffset = e.offset + BigInt(e.length);
        }
        return gzipSync(Buffer.from(bytes), { level: 1 });
      };
      const writeSyntheticMultiLeaf = (
        filePath: string,
        leafConfigs: Array<{ startTileId: bigint; entryCount: number }>,
      ): void => {
        const leafBuffers: Buffer[] = [];
        const rootEntries: Array<{
          tileId: bigint;
          offset: bigint;
          length: number;
          runLength: number;
        }> = [];
        let leafOffsetCursor = 0n;
        let totalEntries = 0n;
        for (const cfg of leafConfigs) {
          const leafEntries = Array.from({ length: cfg.entryCount }, (_, idx) => ({
            tileId: cfg.startTileId + BigInt(idx),
            offset: 0n,
            length: 4,
            runLength: 1,
          }));
          const encodedLeaf = encodeSyntheticDir(leafEntries);
          rootEntries.push({
            tileId: cfg.startTileId,
            offset: leafOffsetCursor,
            length: encodedLeaf.length,
            runLength: 0,
          });
          leafBuffers.push(encodedLeaf);
          leafOffsetCursor += BigInt(encodedLeaf.length);
          totalEntries += BigInt(cfg.entryCount);
        }
        const rootDir = encodeSyntheticDir(rootEntries);
        const metadataBuf = gzipSync(Buffer.from(JSON.stringify({ vector_layers: [] })));
        const leafSection = Buffer.concat(leafBuffers);
        const tileData = Buffer.from("tile");

        const header = Buffer.alloc(127);
        header.write("PMTiles", 0, "ascii");
        header.writeUInt8(3, 7);
        const rootOffset = 127n;
        const metadataOffset = rootOffset + BigInt(rootDir.length);
        const leafOffset = metadataOffset + BigInt(metadataBuf.length);
        const tileDataOffset = leafOffset + BigInt(leafSection.length);
        header.writeBigUInt64LE(rootOffset, 8);
        header.writeBigUInt64LE(BigInt(rootDir.length), 16);
        header.writeBigUInt64LE(metadataOffset, 24);
        header.writeBigUInt64LE(BigInt(metadataBuf.length), 32);
        header.writeBigUInt64LE(leafOffset, 40);
        header.writeBigUInt64LE(BigInt(leafSection.length), 48);
        header.writeBigUInt64LE(tileDataOffset, 56);
        header.writeBigUInt64LE(BigInt(tileData.length), 64);
        header.writeBigUInt64LE(totalEntries, 72);
        header.writeBigUInt64LE(totalEntries, 80);
        header.writeBigUInt64LE(1n, 88);
        header.writeUInt8(1, 96);
        header.writeUInt8(2, 97);
        header.writeUInt8(1, 98);
        header.writeUInt8(1, 99);
        header.writeUInt8(0, 100);
        header.writeUInt8(14, 101);
        writeFileSync(
          filePath,
          Buffer.concat([header, rootDir, metadataBuf, leafSection, tileData]),
        );
      };

      // Case 1: 10 sparse leaves -> max 4 retained leaves, O(1) consecutive hit on same leaf.
      const manyLeavesPath = join(root, "many-leaves.pmtiles");
      writeSyntheticMultiLeaf(
        manyLeavesPath,
        Array.from({ length: 10 }, (_, i) => ({
          startTileId: BigInt(1000 + i * 100),
          entryCount: 50,
        })),
      );
      const pmMany = openLocalPmtiles(manyLeavesPath);
      try {
        for (let i = 0; i < 10; i++) {
          const base = BigInt(1000 + i * 100);
          expect(pmMany.lookupCompressedByTileId(base)).toBeDefined();
          const bytesAfterFirst = pmMany.bytesRead;
          expect(pmMany.lookupCompressedByTileId(base + 1n)).toBeDefined();
          expect(pmMany.bytesRead).toBe(bytesAfterFirst);
          expect(pmMany.leafCacheCount).toBeLessThanOrEqual(4);
          expect(pmMany.leafCacheEntries).toBeLessThanOrEqual(250_000);
        }
        expect(pmMany.leafCacheCount).toBe(4);
        expect(pmMany.leafCacheEntries).toBe(200);
      } finally {
        pmMany.close();
      }

      // Case 2: 2 large leaves (150,000 entries each) -> aggregate budget (250,000) evicts leaf 1.
      const largeLeavesPath = join(root, "large-leaves.pmtiles");
      writeSyntheticMultiLeaf(largeLeavesPath, [
        { startTileId: 1_000_000n, entryCount: 150_000 },
        { startTileId: 2_000_000n, entryCount: 150_000 },
      ]);
      const pmLarge = openLocalPmtiles(largeLeavesPath);
      try {
        expect(pmLarge.lookupCompressedByTileId(1_000_000n)).toBeDefined();
        expect(pmLarge.leafCacheCount).toBe(1);
        expect(pmLarge.leafCacheEntries).toBe(150_000);
        expect(pmLarge.lookupCompressedByTileId(2_000_000n)).toBeDefined();
        expect(pmLarge.leafCacheCount).toBe(1);
        expect(pmLarge.leafCacheEntries).toBe(150_000);
      } finally {
        pmLarge.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("streams zoom-24 Hilbert ranges lazily in ascending order with immediate cap cutoff", async () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-pmtiles-"));
    try {
      const mbtiles = join(root, "z24.mbtiles");
      const sourcePmtiles = join(root, "z24-source.pmtiles");
      const smallCopy = join(root, "z24-small-copy.pmtiles");
      const hugeCapped = join(root, "z24-huge-capped.pmtiles");

      const z24SmallBounds = { west: 0, south: -0.0001, east: 0.0001, north: 0 };
      const z24HugeBounds = { west: 0, south: -40, east: 40, north: 0 };
      const z24Source: OfflinePackageSourceDescriptor = {
        ...source,
        datasetVersion: "z24-fixture",
        sourceMaxZoom: 24,
        sourceBounds: z24HugeBounds,
      };
      const smallReq = canonicalizeOfflinePackageRequest(
        { bbox: z24SmallBounds, minZoom: 24, maxZoom: 24, provider: "openmapx" },
        z24Source,
      );
      const hugeReq = canonicalizeOfflinePackageRequest(
        { bbox: z24HugeBounds, minZoom: 24, maxZoom: 24, provider: "openmapx" },
        z24Source,
      );

      // Populate the 4x4 corner starting at (2^23, 2^23), which is the opening Hilbert
      // prefix of the 40x40 degree bbox at zoom 24 (> 3.7e12 candidate tiles).
      const db = new DatabaseSync(mbtiles);
      db.exec(`
        CREATE TABLE metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE tiles (
          zoom_level INTEGER NOT NULL,
          tile_column INTEGER NOT NULL,
          tile_row INTEGER NOT NULL,
          tile_data BLOB NOT NULL,
          PRIMARY KEY (zoom_level, tile_column, tile_row)
        );
      `);
      const meta = db.prepare("INSERT INTO metadata (name, value) VALUES (?, ?)");
      meta.run("format", "pbf");
      meta.run("compression", "none");
      meta.run("bounds", "0,-40,40,0");
      meta.run("minzoom", "24");
      meta.run("maxzoom", "24");
      meta.run("json", JSON.stringify({ vector_layers: [{ id: "roads", fields: {} }] }));
      const insert = db.prepare(
        "INSERT INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (?, ?, ?, ?)",
      );
      const tileCount = 2 ** 24;
      const base = 2 ** 23;
      for (let dx = 0; dx < 4; dx++) {
        for (let dy = 0; dy < 4; dy++) {
          const x = base + dx;
          const y = base + dy;
          const payload = Buffer.from(`z24:${dx},${dy}`.padEnd(100, "."));
          insert.run(24, x, tileCount - 1 - y, payload);
        }
      }
      db.close();

      const fromMbtiles = await extractPmtilesPackage({
        sourceMbtilesPath: mbtiles,
        destinationPath: sourcePmtiles,
        request: smallReq,
      });
      expect(fromMbtiles.tileCount).toBe(16);

      // Re-extracting from PMTiles verifies strictly ascending Hilbert order across all
      // 4 quadrant orientations (encodeDirectory/decodeDirectory reject out-of-order IDs).
      const fromPmtiles = await extractPmtilesPackage({
        sourcePmtilesPath: sourcePmtiles,
        destinationPath: smallCopy,
        request: smallReq,
      });
      expect(fromPmtiles.tileCount).toBe(16);
      expect(fromPmtiles.sha256).toBe(fromMbtiles.sha256);
      for (let dx = 0; dx < 4; dx++) {
        for (let dy = 0; dy < 4; dy++) {
          expect(await readPmtilesTile(smallCopy, 24, base + dx, base + dy)).toEqual(
            Buffer.from(`z24:${dx},${dy}`.padEnd(100, ".")),
          );
        }
      }

      // Huge 40x40 degree bbox at zoom 24 (> 4,194,304 candidate tiles) must hit the byte cap
      // lazily on the opening Hilbert tiles without allocating any upfront block array.
      const started = Date.now();
      await expect(
        extractPmtilesPackage({
          sourcePmtilesPath: sourcePmtiles,
          destinationPath: hugeCapped,
          maxPackageBytes: 250,
          request: hugeReq,
        }),
      ).rejects.toThrow("offline package extraction limit exceeded");
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(() => statSync(hugeCapped)).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
