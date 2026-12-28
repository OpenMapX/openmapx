import { access, mkdtemp, rename, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { haversineMeters } from "@openmapx/core";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSwissDatasets, extractZipEntryText, type SwissServicePoint } from "../datasets.js";
import { memoryCache, testHttp } from "./helpers.js";

const archiveBarrier = vi.hoisted(() => ({
  hold: false,
  reached: undefined as undefined | (() => void),
  release: undefined as undefined | Promise<void>,
  replace: undefined as undefined | (() => Promise<void>),
  closeError: false,
  createdDirectories: [] as string[],
  created: undefined as undefined | (() => void),
}));
vi.mock("node:fs/promises", async (load) => {
  const original = await load<typeof import("node:fs/promises")>();
  return {
    ...original,
    mkdtemp: async (...args: Parameters<typeof original.mkdtemp>) => {
      const directory = await original.mkdtemp(...args);
      if (String(args[0]).includes("/swiss-occupancy-")) {
        archiveBarrier.createdDirectories.push(String(directory));
        archiveBarrier.created?.();
      }
      return directory;
    },
    stat: async (...args: Parameters<typeof original.stat>) => {
      const stats = await original.stat(...args);
      const replace = archiveBarrier.replace;
      archiveBarrier.replace = undefined;
      await replace?.();
      return stats;
    },
    open: async (...args: Parameters<typeof original.open>) => {
      const file = await original.open(...args);
      const close = file.close.bind(file);
      vi.spyOn(file, "close").mockImplementation(async () => {
        await close();
        if (archiveBarrier.closeError) throw new Error("File close failed");
      });
      const stat = file.stat.bind(file);
      vi.spyOn(file, "stat").mockImplementation(async () => {
        const stats = await stat();
        const replace = archiveBarrier.replace;
        archiveBarrier.replace = undefined;
        await replace?.();
        return stats;
      });
      const readChunk = file.read.bind(file);
      vi.spyOn(file, "read").mockImplementation((async (
        ...readArgs: Parameters<typeof file.read>
      ) => {
        const result = await readChunk(...readArgs);
        if (archiveBarrier.hold && String(args[0]).includes("swiss-occupancy")) {
          archiveBarrier.hold = false;
          archiveBarrier.reached?.();
          await archiveBarrier.release;
        }
        return result;
      }) as typeof file.read);
      const read = file.readFile.bind(file);
      vi.spyOn(file, "readFile").mockImplementation(async () => {
        const bytes = await read();
        if (archiveBarrier.hold && String(args[0]).includes("swiss-occupancy")) {
          archiveBarrier.hold = false;
          archiveBarrier.reached?.();
          await archiveBarrier.release;
        }
        return bytes;
      });
      return file;
    },
    readFile: async (...args: Parameters<typeof original.readFile>) => {
      const bytes = await original.readFile(...args);
      if (archiveBarrier.hold && String(args[0]).includes("swiss-occupancy")) {
        archiveBarrier.hold = false;
        archiveBarrier.reached?.();
        await archiveBarrier.release;
      }
      return bytes;
    },
  };
});

const temporaryDirectories: string[] = [];

it("owns business receipts and fences invalidated fills per dataset instance", async () => {
  const sourceId = "opentransportdata-ch-go-realtime";
  const receipt = { sourceId, name: "Generation A" };
  const state = memoryCache();
  const csv = "sboid;abbreviationEn;complete\nch:1:sboid:1;SBB;YES";
  let release!: () => void;
  let reached!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const fetchMock = vi.fn(async () => {
    reached();
    await pending;
    return new Response(csv, { headers: { "content-type": "text/csv" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  const a = createSwissDatasets({
    http: testHttp(),
    cache: state.cache,
    contributors: { [sourceId]: [receipt] },
  });
  const first = a.loadSwissBusinessOrganisationDatasets();
  const sameAcquisition = a.loadSwissBusinessOrganisationDatasets();
  await started;
  state.invalidate();
  receipt.name = "Changed outside instance";
  release();
  expect((await first).entries[0]?.contributors).toContainEqual({ sourceId, name: "Generation A" });
  expect(await sameAcquisition).toBe(await first);
  await a.loadSwissBusinessOrganisationDatasets();
  expect(fetchMock).toHaveBeenCalledTimes(4);
  await a.dispose();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  archiveBarrier.hold = false;
  archiveBarrier.replace = undefined;
  archiveBarrier.closeError = false;
  archiveBarrier.created = undefined;
  await Promise.all(
    archiveBarrier.createdDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe("Swiss occupancy forecast archive inputs", () => {
  it.each([
    ["2025-02-*", "123"],
    ["2025/02/03", "123"],
    ["2025..02", "123"],
    ["2025-02-03", "-123"],
  ])("returns null without touching the archive for unsafe tokens", async (opDate, operatorRef) => {
    const fetchMock = vi.fn(() => {
      throw new Error("archive should not be touched");
    });
    vi.stubGlobal("fetch", fetchMock);

    const datasets = createSwissDatasets({
      http: testHttp(),
      cache: memoryCache().cache,
      contributors: {},
    });
    await expect(
      datasets.loadSwissOccupancyForecastDataset(opDate, operatorRef),
    ).resolves.toBeNull();
    await datasets.dispose();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("extracts the exact matching entry from an in-process ZIP archive", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-swiss-occupancy-"));
    temporaryDirectories.push(directory);
    const zipPath = join(directory, "fixture.zip");
    const entryName = "2025-02-03/operator-123.json";
    await writeFile(
      zipPath,
      zipSync({
        [entryName]: strToU8('{"operatorRef":"123","trains":[]}'),
        "2025-02-03/operator-123-other.json": strToU8('{"operatorRef":"other"}'),
      }),
    );

    await expect(extractZipEntryText(zipPath, entryName)).resolves.toBe(
      '{"operatorRef":"123","trains":[]}',
    );
  });

  it("extracts the inspected archive generation when its path is replaced during inspection", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-swiss-occupancy-"));
    temporaryDirectories.push(directory);
    const zipPath = join(directory, "fixture.zip");
    const replacementPath = join(directory, "replacement.zip");
    const entryName = "2025-02-03/operator-123.json";
    await writeFile(zipPath, zipSync({ [entryName]: strToU8("original archive") }));
    await writeFile(replacementPath, zipSync({ [entryName]: strToU8("replacement archive") }));
    archiveBarrier.replace = () => rename(replacementPath, zipPath);
    await expect(extractZipEntryText(zipPath, entryName)).resolves.toBe("original archive");
    await expect(extractZipEntryText(zipPath, entryName)).resolves.toBe("replacement archive");
  });

  it.each([false, true])(
    "preserves archive extraction fallback despite a close failure (invalid archive: %s)",
    async (invalid) => {
      const directory = await mkdtemp(join(tmpdir(), "openmapx-swiss-occupancy-"));
      temporaryDirectories.push(directory);
      const zipPath = join(directory, "fixture.zip");
      const entryName = "2025-02-03/operator-123.json";
      await writeFile(
        zipPath,
        invalid ? "invalid archive" : zipSync({ [entryName]: strToU8("original archive") }),
      );
      archiveBarrier.closeError = true;
      await expect(extractZipEntryText(zipPath, entryName)).resolves.toBe(
        invalid ? null : "original archive",
      );
    },
  );

  it("extracts stored (method 0) and deflated (method 8) entries, strips UTF-8 BOM, and handles missing or empty entries", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-swiss-occupancy-"));
    temporaryDirectories.push(directory);
    const zipPath = join(directory, "mixed.zip");
    const entries: Record<string, Uint8Array | [Uint8Array, { level: 0 | 6 }]> = {
      "2025-02-03/operator-stored.json": [strToU8('{"mode":"stored"}'), { level: 0 }],
      "2025-02-03/operator-deflated.json": [
        strToU8(`{"mode":"deflated","pad":"${"x".repeat(4096)}"}`),
        { level: 6 },
      ],
      "2025-02-03/operator-bom.json": [strToU8('\uFEFF{"bom":true}'), { level: 6 }],
      "2025-02-03/operator-empty.json": [strToU8(""), { level: 0 }],
      "2025-02-03/operator-bom-only.json": [strToU8("\uFEFF"), { level: 6 }],
    };
    for (let i = 0; i < 60; i++) {
      entries[`2025-02-03/operator-extra-${i}.json`] = [
        strToU8(JSON.stringify({ idx: i, data: "payload".repeat(64) })),
        { level: 6 },
      ];
    }
    await writeFile(zipPath, zipSync(entries));

    await expect(extractZipEntryText(zipPath, "2025-02-03/operator-stored.json")).resolves.toBe(
      '{"mode":"stored"}',
    );
    await expect(extractZipEntryText(zipPath, "2025-02-03/operator-deflated.json")).resolves.toBe(
      `{"mode":"deflated","pad":"${"x".repeat(4096)}"}`,
    );
    await expect(extractZipEntryText(zipPath, "2025-02-03/operator-bom.json")).resolves.toBe(
      '{"bom":true}',
    );
    await expect(extractZipEntryText(zipPath, "2025-02-03/operator-extra-42.json")).resolves.toBe(
      JSON.stringify({ idx: 42, data: "payload".repeat(64) }),
    );
    await expect(
      extractZipEntryText(zipPath, "2025-02-03/operator-empty.json"),
    ).resolves.toBeNull();
    await expect(
      extractZipEntryText(zipPath, "2025-02-03/operator-bom-only.json"),
    ).resolves.toBeNull();
    await expect(extractZipEntryText(zipPath, "2025-02-03/missing.json")).resolves.toBeNull();
  });

  it("rejects truncated archives, CRC-mismatched entries, >64 MiB archives, and zip bombs", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openmapx-swiss-occupancy-"));
    temporaryDirectories.push(directory);
    const entryName = "2025-02-03/operator-11.json";

    // Truncated archive
    const validZip = Buffer.from(zipSync({ [entryName]: strToU8('{"ok":true}') }));
    const truncatedPath = join(directory, "truncated.zip");
    await writeFile(truncatedPath, validZip.subarray(0, validZip.length - 10));
    await expect(extractZipEntryText(truncatedPath, entryName)).resolves.toBeNull();

    // Corrupted CRC-32 in central directory
    const badCrcZip = Buffer.from(validZip);
    const cdOffset = badCrcZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(cdOffset).toBeGreaterThan(-1);
    badCrcZip.writeUInt32LE(
      (badCrcZip.readUInt32LE(cdOffset + 16) ^ 0xffffffff) >>> 0,
      cdOffset + 16,
    );
    const badCrcPath = join(directory, "bad-crc.zip");
    await writeFile(badCrcPath, badCrcZip);
    await expect(extractZipEntryText(badCrcPath, entryName)).resolves.toBeNull();

    // Archive exceeding 64 MiB limit (sparse file)
    const oversizedPath = join(directory, "oversized.zip");
    await writeFile(oversizedPath, validZip);
    await truncate(oversizedPath, 64 * 1024 * 1024 + 1);
    await expect(extractZipEntryText(oversizedPath, entryName)).resolves.toBeNull();

    // Zip bomb: 33 MiB of zeros compresses to ~33 KiB
    const bombZip = Buffer.from(
      zipSync({ [entryName]: new Uint8Array(33 * 1024 * 1024) }, { level: 9 }),
    );
    const bombPath = join(directory, "bomb-declared.zip");
    await writeFile(bombPath, bombZip);
    await expect(extractZipEntryText(bombPath, entryName)).resolves.toBeNull();

    // Forged zip bomb: spoof CD uncompressedSize down to 100 bytes to bypass header check
    const forgedBombZip = Buffer.from(bombZip);
    const bombCdOffset = forgedBombZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(bombCdOffset).toBeGreaterThan(-1);
    forgedBombZip.writeUInt32LE(100, bombCdOffset + 24);
    const forgedBombPath = join(directory, "bomb-forged.zip");
    await writeFile(forgedBombPath, forgedBombZip);
    await expect(extractZipEntryText(forgedBombPath, entryName)).resolves.toBeNull();
  });

  it("invalidates cached central directory metadata when the archive file is replaced on disk", async () => {
    const zipV1 = zipSync({
      "2025-02-03/operator-11.json": strToU8('{"dataSource":"v1-11","trains":[]}'),
      "2025-02-03/operator-22.json": strToU8('{"dataSource":"v1-22","trains":[]}'),
    });
    const zipV2 = zipSync({
      "2025-02-03/operator-11.json": strToU8('{"dataSource":"v2-11","trains":[]}'),
      "2025-02-03/operator-22.json": strToU8('{"dataSource":"v2-22-replaced-content","trains":[]}'),
    });
    vi.stubGlobal("fetch", async () => new Response(zipV1));
    const datasets = createSwissDatasets({
      http: testHttp(),
      cache: memoryCache().cache,
      contributors: {},
    });
    expect(await datasets.loadSwissOccupancyForecastDataset("2025-02-03", "11")).toMatchObject({
      dataSource: "v1-11",
    });

    // Replace the temp archive on disk underneath the cached archive path
    const archiveDir = archiveBarrier.createdDirectories.at(-1);
    if (!archiveDir) throw new Error("Expected archive directory to be created");
    const archivePath = join(archiveDir, "dataset.zip");
    const replacementPath = join(archiveDir, "dataset-v2.zip");
    await writeFile(replacementPath, zipV2);
    await rename(replacementPath, archivePath);

    // Loading an uncached operator must detect the changed stat (ino/size/mtime) and re-parse CD
    expect(await datasets.loadSwissOccupancyForecastDataset("2025-02-03", "22")).toMatchObject({
      dataSource: "v2-22-replaced-content",
    });
    await datasets.dispose();
  });
});

describe("Swiss service point search and nearby indexing parity", () => {
  function naiveSearchServicePoints(
    servicePoints: SwissServicePoint[],
    query: string,
    limit: number,
  ): SwissServicePoint[] {
    const normalizedQuery = query.toLowerCase().replace(/\s+/g, " ").trim();
    if (!normalizedQuery) return [];
    return servicePoints
      .map((servicePoint) => {
        const haystack = [
          servicePoint.name,
          servicePoint.localityName,
          servicePoint.municipalityName,
          servicePoint.didok,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase()
          .replace(/\s+/g, " ")
          .trim();
        let score = 0;
        if (haystack.startsWith(normalizedQuery)) score += 100;
        if (haystack.includes(normalizedQuery)) score += 50;
        if (servicePoint.name.toLowerCase() === query.toLowerCase()) score += 25;
        return { score, servicePoint };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.servicePoint.name.localeCompare(b.servicePoint.name))
      .slice(0, limit)
      .map((entry) => entry.servicePoint);
  }

  function naiveNearbyServicePoints(
    servicePoints: SwissServicePoint[],
    lat: number,
    lng: number,
    radiusMeters: number,
    limit = 80,
  ): SwissServicePoint[] {
    return servicePoints
      .map((servicePoint) => ({
        distance: haversineMeters(lat, lng, servicePoint.lat, servicePoint.lng),
        servicePoint,
      }))
      .filter((entry) => entry.distance <= radiusMeters)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, limit)
      .map((entry) => entry.servicePoint);
  }

  it("matches linear-scan search and nearby oracles across diacritics, tie-breaks, cell boundaries, and radii", async () => {
    const header =
      "sloid;number;designationOfficial;designationLong;meansOfTransport;categories;businessOrganisation;businessOrganisationAbbreviationDe;businessOrganisationDescriptionDe;cantonName;isoCountryCode;localityName;municipalityName;stopPointType;uicCountryCode;wgs84East;wgs84North";
    const rows: string[] = [header];
    const specialStops: Array<[string, string, string, string, string, number, number]> = [
      ["ch:1:sloid:1001", "8503000", "Zürich HB", "Zürich", "Zürich", 47.377847, 8.540192],
      ["ch:1:sloid:1002", "8503001", "Zürich HB", "Zürich", "Zürich", 47.377847, 8.540192], // exact duplicate name + coords
      ["ch:1:sloid:1003", "8503002", "Zürich Stadelhofen", "Zürich", "Zürich", 47.366611, 8.548492],
      ["ch:1:sloid:1004", "8501008", "Genève", "Genève", "Genève", 46.210217, 6.142447],
      ["ch:1:sloid:1005", "8501026", "Genève-Aéroport", "Meyrin", "Meyrin", 46.232541, 6.111991],
      [
        "ch:1:sloid:1006",
        "8504300",
        "Biel/Bienne",
        "Biel/Bienne",
        "Biel/Bienne",
        47.132934,
        7.242904,
      ],
      ["ch:1:sloid:1007", "8506302", "St. Gallen", "St. Gallen", "St. Gallen", 47.423175, 9.369889],
      [
        "ch:1:sloid:1008",
        "8506303",
        "St. Gallen Winkeln",
        "St. Gallen",
        "St. Gallen",
        47.4041,
        9.3001,
      ],
      ["ch:1:sloid:1009", "8507000", "Bern", "Bern", "Bern", 46.948832, 7.439122],
      ["ch:1:sloid:1010", "8507001", "Bern Wankdorf", "Bern", "Bern", 46.9685, 7.4662],
      [
        "ch:1:sloid:1011",
        "8501390",
        "Château-d'Oex",
        "Château-d'Oex",
        "Château-d'Oex",
        46.4731,
        7.1355,
      ],
      ["ch:1:sloid:1012", "8509000", "Boundary North", "Cell", "Cell", 47.05, 8.5],
      ["ch:1:sloid:1013", "8509001", "Boundary South", "Cell", "Cell", 47.04999, 8.49999],
      ["ch:1:sloid:1014", "8509002", "A", "Single", "Single", 47.0, 8.5],
      ["ch:1:sloid:1015", "8509003", "AB", "Double", "Double", 47.0, 8.5],
    ];
    for (const [sloid, didok, name, locality, municipality, lat, lng] of specialStops) {
      rows.push(
        `${sloid};${didok};${name};${name};RAIL;STOP;ch:1:sboid:1;SBB;SBB;ZH;CH;${locality};${municipality};STANDARD;85;${lng};${lat}`,
      );
    }

    const towns = [
      "Zürich",
      "Genève",
      "Biel/Bienne",
      "St. Gallen",
      "Bern",
      "Basel",
      "Lausanne",
      "Luzern",
      "Lugano",
      "Küsnacht",
      "Winterthur",
    ];
    for (let i = 0; i < 600; i++) {
      const town = towns[i % towns.length] ?? "Zürich";
      const lat = 45.85 + ((i * 3571) % 1900) * 0.001;
      const lng = 6.0 + ((i * 4219) % 4200) * 0.001;
      rows.push(
        `ch:1:sloid:${2000 + i};${8510000 + i};${town} Bahnhof ${i % 40};${town} Long ${i};BUS;STOP;ch:1:sboid:1;SBB;SBB;ZH;CH;${town};${town};STANDARD;85;${lng.toFixed(6)};${lat.toFixed(6)}`,
      );
    }

    const servicePointCsv = rows.join("\n");
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("actual-date-swiss-service-point.csv")
        ? new Response(servicePointCsv)
        : new Response("sloid;parentSloidServicePoint"),
    );

    const datasets = createSwissDatasets({
      http: testHttp(),
      cache: memoryCache().cache,
      contributors: {},
    });
    const loaded = await datasets.loadSwissStopDatasets();
    const allStops = loaded.servicePoints;

    const searchQueries = [
      "",
      "   ",
      "a",
      "z",
      "8",
      "ab",
      "zü",
      "be",
      "st",
      "85",
      "Zürich",
      "Zürich HB",
      "  zürich   hb  ",
      "Genève",
      "genève-a",
      "Biel/Bienne",
      "bienne",
      "St. Gallen",
      "gallen",
      "Château-d'Oex",
      "küsnacht",
      "Bahnhof 12",
      "nhof",
      "8503000",
      "5030",
      "8510042",
      "does-not-exist-xyz",
    ];
    for (const query of searchQueries) {
      for (const limit of [0, 1, 5, 20, 100]) {
        const actual = await datasets.searchSwissServicePoints(query, limit);
        const expected = naiveSearchServicePoints(allStops, query, limit);
        expect(
          actual.map((sp) => sp.servicePointSloid),
          `search mismatch for query=${JSON.stringify(query)} limit=${limit}`,
        ).toEqual(expected.map((sp) => sp.servicePointSloid));
      }
    }

    const nearbyQueries: Array<[number, number, number, number]> = [
      [47.377847, 8.540192, 0, 10], // exact 0m + duplicate coords tie-break
      [47.377847, 8.540192, 500, 10],
      [47.377847, 8.540192, 5_000, 20],
      [47.05001, 8.50001, 20, 10], // cell boundary point across 47.05 / 8.50
      [47.04999, 8.49999, 50, 10],
      [46.948832, 7.439122, 50_000, 50],
      [46.948832, 7.439122, 150_000, 80], // >100km fallback path
      [46.948832, 7.439122, Number.POSITIVE_INFINITY, 15],
      [46.948832, 7.439122, -10, 10],
      [47.377847, 8.540192, 5_000, 0],
      [0, 0, 1_000, 10], // empty results
    ];
    for (const [lat, lng, radius, limit] of nearbyQueries) {
      const actual = await datasets.findSwissNearbyServicePoints(lat, lng, radius, limit);
      const expected = naiveNearbyServicePoints(allStops, lat, lng, radius, limit);
      expect(
        actual.map((sp) => sp.servicePointSloid),
        `nearby mismatch for (${lat}, ${lng}, r=${radius}, limit=${limit})`,
      ).toEqual(expected.map((sp) => sp.servicePointSloid));
    }

    await datasets.dispose();
  });
});

it("keeps the acquired archive bytes and notice together through a concurrent refresh", async () => {
  vi.resetModules();
  const archive = (version: string) =>
    zipSync(
      Object.fromEntries(
        ["11", "22", "33"].map((operator) => [
          `2025-02-03/operator-${operator}.json`,
          strToU8(JSON.stringify({ dataSource: version, trains: [] })),
        ]),
      ),
    );
  let downloadedArchive = archive("A");
  const refreshedArchive = archive("B");
  vi.stubGlobal("fetch", async () => new Response(downloadedArchive));
  let now = 1_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const state = memoryCache();
  const sourceId = "opentransportdata-ch-occupancy-forecast";
  const a = { sourceId, name: "Archive A", notes: "Notice A" };
  const datasets = createSwissDatasets({
    http: testHttp(),
    cache: state.cache,
    contributors: { [sourceId]: [a] },
  });
  expect(await datasets.loadSwissOccupancyForecastDataset("2025-02-03", "11")).toMatchObject({
    dataSource: "A",
    contributors: [a],
  });
  const reached = new Promise<void>((resolve) => {
    archiveBarrier.reached = resolve;
  });
  let release!: () => void;
  archiveBarrier.release = new Promise<void>((resolve) => {
    release = resolve;
  });
  archiveBarrier.hold = true;
  const retainedReader = datasets.loadSwissOccupancyForecastDataset("2025-02-03", "22");
  await reached;
  try {
    now += 6 * 60 * 60 * 1000 + 1;
    downloadedArchive = refreshedArchive;
    const b = { sourceId, name: "Archive B", notes: "Notice B" };
    const replacement = createSwissDatasets({
      http: testHttp(),
      cache: memoryCache().cache,
      contributors: { [sourceId]: [b] },
    });
    expect(await replacement.loadSwissOccupancyForecastDataset("2025-02-03", "33")).toMatchObject({
      dataSource: "B",
      contributors: [b],
    });
    await replacement.dispose();
    expect(await datasets.loadSwissOccupancyForecastDataset("2025-02-03", "33")).toMatchObject({
      dataSource: "B",
      contributors: [a],
    });
  } finally {
    release();
  }
  expect(await retainedReader).toMatchObject({ dataSource: "A", contributors: [a] });
  expect(await datasets.loadSwissOccupancyForecastDataset("2025-02-03", "22")).toMatchObject({
    dataSource: "B",
    contributors: [a],
  });
  await datasets.dispose();
});

it("preserves the successful business feed without caching a failed partial acquisition", async () => {
  const realtime = "sboid;abbreviationEn;complete\nch:1:sboid:1;SBB;YES";
  const fetchMock = vi.fn(async (url: string) => {
    if (url.includes("go-siri-sx")) throw new Error("Feed unavailable");
    return new Response(realtime, { headers: { "content-type": "text/csv" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  const datasets = createSwissDatasets({
    http: testHttp(),
    cache: memoryCache().cache,
    contributors: {},
  });
  expect((await datasets.loadSwissBusinessOrganisationDatasets()).entries).toMatchObject([
    { abbreviation: "SBB", hasRealtimeData: true },
  ]);
  expect((await datasets.loadSwissBusinessOrganisationDatasets()).entries).toHaveLength(1);
  expect(fetchMock).toHaveBeenCalledTimes(4);
  await datasets.dispose();
});

it("applies changed source policy before using a cached combined business dataset", async () => {
  let realtimeAllowed = true;
  const fetchMock = vi.fn(
    async (url: string) =>
      new Response(
        url.includes("go-realtime")
          ? "sboid;abbreviationEn;complete\nch:1:sboid:1;REAL;YES"
          : "sboid;abbreviationEn;participantRef\nch:1:sboid:2;SIRI;2",
        { headers: { "content-type": "text/csv" } },
      ),
  );
  vi.stubGlobal("fetch", fetchMock);
  const datasets = createSwissDatasets({
    http: testHttp(),
    cache: memoryCache().cache,
    contributors: {},
    isSourceAllowed: async (id) => id !== "opentransportdata-ch-go-realtime" || realtimeAllowed,
  });
  expect((await datasets.loadSwissBusinessOrganisationDatasets()).entries).toHaveLength(2);
  realtimeAllowed = false;
  expect((await datasets.loadSwissBusinessOrganisationDatasets()).entries).toMatchObject([
    { abbreviation: "SIRI" },
  ]);
  expect(fetchMock.mock.calls.filter(([url]) => url.includes("go-realtime"))).toHaveLength(1);
  await datasets.dispose();
});

it("bypasses local occupancy caches while unavailable and cleans temporary archives", async () => {
  const zip = zipSync({ "2025-02-03/operator-123.json": strToU8('{"dataSource":"fresh"}') });
  const fetchMock = vi.fn(async () => new Response(zip));
  vi.stubGlobal("fetch", fetchMock);
  const state = memoryCache();
  const datasets = createSwissDatasets({ http: testHttp(), cache: state.cache, contributors: {} });
  state.invalidate(false);
  expect(await datasets.loadSwissOccupancyForecastDataset("2025-02-03", "123")).toMatchObject({
    dataSource: "fresh",
  });
  expect(await datasets.loadSwissOccupancyForecastDataset("2025-02-03", "123")).toMatchObject({
    dataSource: "fresh",
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  for (const directory of archiveBarrier.createdDirectories)
    await expect(access(directory)).rejects.toThrow();
  state.invalidate(true);
  await datasets.loadSwissOccupancyForecastDataset("2025-02-03", "123");
  await datasets.loadSwissOccupancyForecastDataset("2025-02-03", "123");
  expect(fetchMock).toHaveBeenCalledTimes(3);
  await datasets.dispose();
  for (const directory of archiveBarrier.createdDirectories)
    await expect(access(directory)).rejects.toThrow();
});

it("removes an invalidated archive that finishes downloading late", async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
  });
  vi.stubGlobal("fetch", async () => new Response(body));
  const state = memoryCache();
  const datasets = createSwissDatasets({ http: testHttp(), cache: state.cache, contributors: {} });
  const created = new Promise<void>((resolve) => {
    archiveBarrier.created = resolve;
  });
  const pending = datasets.loadSwissOccupancyForecastDataset("2025-02-03", "123");
  await created;
  state.invalidate();
  controller.enqueue(zipSync({ "2025-02-03/operator-123.json": strToU8('{"dataSource":"old"}') }));
  controller.close();
  expect(await pending).toBeNull();
  for (const directory of archiveBarrier.createdDirectories)
    await expect(access(directory)).rejects.toThrow();
  await datasets.dispose();
});

it("reads master data whose values contain quotation marks", async () => {
  vi.stubGlobal("fetch", async (url: string) =>
    url.endsWith("actual-date-swiss-service-point.csv")
      ? new Response(
          'sloid;number;designationOfficial;wgs84North;wgs84East\nch:1:sloid:1;8500001;Rest. "Krone";46.9;7.4\n',
        )
      : new Response("sloid;parentSloidServicePoint"),
  );
  const datasets = createSwissDatasets({
    http: testHttp(),
    cache: memoryCache().cache,
    contributors: {},
  });
  const { servicePoints } = await datasets.loadSwissStopDatasets();
  expect(servicePoints).toMatchObject([{ didok: "8500001", name: 'Rest. "Krone"' }]);
  await datasets.dispose();
});

it("asks again after an answer without any stop", async () => {
  let stops = "Service temporarily unavailable";
  vi.stubGlobal(
    "fetch",
    async (url: string) =>
      new Response(url.endsWith("actual-date-swiss-service-point.csv") ? stops : "sloid"),
  );
  const datasets = createSwissDatasets({
    http: testHttp(),
    cache: memoryCache().cache,
    contributors: {},
  });
  await expect(datasets.loadSwissStopDatasets()).rejects.toThrow("service points unavailable");
  stops =
    "sloid;number;designationOfficial;wgs84North;wgs84East\nch:1:sloid:1;8500001;Bern;46.9;7.4";
  expect((await datasets.loadSwissStopDatasets()).servicePoints).toHaveLength(1);
  await datasets.dispose();
});

it("checks occupancy source policy before using an already cached archive", async () => {
  let allowed = true;
  const fetchMock = vi.fn(
    async () =>
      new Response(
        zipSync({
          "2025-02-03/operator-123.json": strToU8('{"dataSource":"cached"}'),
        }),
      ),
  );
  vi.stubGlobal("fetch", fetchMock);
  const datasets = createSwissDatasets({
    http: testHttp(),
    cache: memoryCache().cache,
    contributors: {},
    isSourceAllowed: async () => allowed,
  });
  expect(await datasets.loadSwissOccupancyForecastDataset("2025-02-03", "123")).toMatchObject({
    dataSource: "cached",
  });
  allowed = false;
  expect(await datasets.loadSwissOccupancyForecastDataset("2025-02-03", "123")).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await datasets.dispose();
});

it("disposal aborts a pending archive body and removes its temporary directory", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel });
  vi.stubGlobal("fetch", async () => new Response(body));
  const datasets = createSwissDatasets({
    http: testHttp(),
    cache: memoryCache().cache,
    contributors: {},
  });
  const created = new Promise<void>((resolve) => {
    archiveBarrier.created = resolve;
  });
  const pending = datasets.loadSwissOccupancyForecastDataset("2025-02-03", "123");
  await created;
  await datasets.dispose();
  expect(await pending).toBeNull();
  expect(cancel).toHaveBeenCalledTimes(1);
  for (const directory of archiveBarrier.createdDirectories)
    await expect(access(directory)).rejects.toThrow();
  await expect(datasets.loadSwissOccupancyForecastDataset("2025-02-03", "123")).rejects.toThrow(
    "Swiss datasets disposed",
  );
});
