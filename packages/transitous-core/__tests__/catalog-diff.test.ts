import { createHash } from "node:crypto";
import { assert, describe, expect, it } from "vitest";
import {
  catalogDiffPage,
  diffCatalogFeeds,
  parseCatalogFeedFile,
  readAtlasFeedSnapshot,
  readCatalogFeedSnapshot,
  reviewCatalogPair,
} from "../src/catalog-diff";
import type { TransitousFeedFile } from "../src/feed-source";

describe("canonical catalog review", () => {
  it("includes same-name endpoint and attribution changes in the review", () => {
    const oldFeeds = new Map([
      [
        "de",
        {
          sources: [
            {
              name: "BVG",
              url: "https://old.test/feed",
              attribution: { text: "Original operator" },
            },
          ],
        },
      ],
    ]);
    const newFeeds = new Map([
      [
        "de",
        {
          sources: [
            { name: "BVG", url: "https://new.test/feed", attribution: { text: "New operator" } },
          ],
        },
      ],
    ]);
    expect(diffCatalogFeeds(oldFeeds, newFeeds).modifiedRegions).toEqual(["de"]);
  });

  it("reports removed feeds and license changes for compatibility review", () => {
    const summary = diffCatalogFeeds(
      new Map([
        [
          "de",
          {
            sources: [
              { name: "BVG", license: { "spdx-identifier": "CC-BY-4.0" } },
              { name: "Removed" },
            ],
          },
        ],
      ]),
      new Map([["de", { sources: [{ name: "BVG", license: { "spdx-identifier": "ODbL-1.0" } }] }]]),
    );
    expect(summary.removedSources).toBe(1);
    expect(summary.licenseChanges).toEqual([{ region: "de", source: "BVG" }]);
  });
  it("reviews endpoints, origins, structured licensing, attribution and policy", () => {
    const before = new Map([
      [
        "de",
        {
          sources: [
            {
              name: "one",
              url: "https://old.test",
              license: { spdx: "CC-BY-4.0", attribution: { text: "Before" } },
              skip: false,
              "transitland-atlas-id": "old",
            },
          ],
        },
      ],
    ]);
    const after = new Map([
      [
        "de",
        {
          sources: [
            {
              name: "one",
              url: "https://new.test",
              license: { spdx: "CC-BY-4.0", attribution: { text: "After" } },
              skip: true,
              "transitland-atlas-id": "new",
            },
          ],
        },
      ],
    ]);
    const review = diffCatalogFeeds(before, after);
    expect(review.changes).toHaveLength(1);
    expect(review.changes[0]).toMatchObject({
      id: "de/one",
      change: "changed",
      fields: ["endpoint", "origin", "license", "eligibility"],
    });
    expect(review.requiresLicenseAcknowledgment).toBe(true);
    expect(review.digest).not.toBe(diffCatalogFeeds(before, before).digest);
  });
  it("does not mistake metadata property order for a changed license", () => {
    const left = new Map([
      [
        "de",
        { sources: [{ name: "one", license: { name: "License", url: "https://license.test" } }] },
      ],
    ]);
    const right = new Map([
      [
        "de",
        { sources: [{ license: { url: "https://license.test", name: "License" }, name: "one" }] },
      ],
    ]);
    expect(diffCatalogFeeds(left, right).total).toBe(0);
    expect(diffCatalogFeeds(left, right).digest).toBe(diffCatalogFeeds(right, left).digest);
  });
  it("paginates every source beyond 100 without changing the complete review digest", () => {
    const sources = Array.from({ length: 211 }, (_, index) => ({
      name: `source-${String(index).padStart(3, "0")}`,
    }));
    const review = diffCatalogFeeds(new Map(), new Map([["at", { sources }]]));
    expect(review.addedRegions).toEqual(["at"]);
    expect(review.requiresLicenseAcknowledgment).toBe(true);
    const pages = [
      catalogDiffPage(review),
      catalogDiffPage(review, 100),
      catalogDiffPage(review, 200),
    ];
    expect(pages.map((page) => page.rows.length)).toEqual([100, 100, 11]);
    expect(new Set(pages.flatMap((page) => page.rows.map((row) => row.id))).size).toBe(211);
    expect(pages.every((page) => page.total === 211 && page.digest === review.digest)).toBe(true);
    expect(pages[2]?.nextOffset).toBeNull();
    expect(() => catalogDiffPage(review, -1)).toThrow();
    expect(() => catalogDiffPage(review, 212)).toThrow();
  });
  it("keeps removed sources and explicitly unknown licenses in the review", () => {
    const review = diffCatalogFeeds(
      new Map([["de", { sources: [{ name: "removed" }] }]]),
      new Map([["at", { sources: [{ name: "added" }] }]]),
    );
    expect(review).toMatchObject({
      removedRegions: ["de"],
      addedRegions: ["at"],
      addedSources: 1,
      removedSources: 1,
      total: 2,
    });
    expect(review.changes.every((row) => row.licenseStatus === "unknown")).toBe(true);
  });
  it.each([
    '{"sources":1}',
    '{"sources":[null]}',
    '{"sources":[{"name":"a"},{"name":"a"}]}',
    '{"sources":[{"url":"https://one.test"}]}',
    "not json",
  ])("refuses malformed/ambiguous source metadata instead of skipping it: %s", (raw) => {
    expect(() => parseCatalogFeedFile(raw)).toThrow();
  });
  it("reads only the named commit and refuses an unreadable or malformed file", async () => {
    const sha = "a".repeat(40),
      calls: string[][] = [];
    const git = async (args: string[]) => {
      calls.push(args);
      const [command, target] = args;
      if (command === "ls-tree") return "de.json\0at.json\0";
      assert.isDefined(target, "git show was called without a target");
      return JSON.stringify({
        sources: [{ name: target.includes("de.json") ? "German" : "Austrian" }],
      });
    };
    expect([...(await readCatalogFeedSnapshot(sha, git)).keys()]).toEqual(["at", "de"]);
    expect(calls.every((args) => args.at(-1)?.startsWith(`${sha}:feeds`))).toBe(true);
    await expect(readCatalogFeedSnapshot("main", git)).rejects.toThrow(/exact commit/);
    await expect(
      readCatalogFeedSnapshot(sha, async (args) =>
        args[0] === "ls-tree" ? "de.json\0" : "invalid json",
      ),
    ).rejects.toThrow();
    await expect(
      readCatalogFeedSnapshot(sha, async () => {
        throw Error("Object is missing");
      }),
    ).rejects.toThrow(/Object is missing/);
  });

  it("reviews GBFS-only URL/eligibility changes, retaining excluded registry rows", () => {
    const row = {
      countryCode: "de",
      name: "Bike",
      location: "Berlin",
      systemId: "bike",
      operatorUrl: "https://operator.test",
      discoveryUrl: "https://old.test/gbfs.json",
      supportedVersions: ["2.3"],
    };
    const feeds = new Map([
      ["de", { sources: [{ name: "bus", spec: "gtfs", url: "https://bus.test" }] }],
    ]);
    const input = {
      previousFeeds: feeds,
      nextFeeds: feeds,
      previousGbfsRows: [row],
      nextGbfsRows: [
        { ...row, discoveryUrl: "https://new.test/gbfs.json" },
        { ...row, systemId: "excluded", countryCode: "at" },
      ],
      countries: ["de"],
      quarantine: [],
      maxAdditions: 500,
    };
    const review = reviewCatalogPair(input);
    expect(review.total).toBe(3);
    expect(review.changes.every((change) => change.region.startsWith("mobilitydata."))).toBe(true);
    expect(
      review.changes.some((change) => JSON.stringify(change.after).includes('"reason":"country"')),
    ).toBe(true);
    expect(review.changes.every((change) => change.licenseStatus === "unknown")).toBe(true);
    expect(review.requiresLicenseAcknowledgment).toBe(true);
    expect(review.digest).not.toBe(reviewCatalogPair({ ...input, nextGbfsRows: [row] }).digest);
  });
});

it("invalidates review policy when compiler flags or failure tolerance change", async () => {
  const { catalogCompilerSettings, catalogReviewInputDigests } = await import(
    "../src/catalog-diff"
  );
  const before = catalogReviewInputDigests(
    {},
    null,
    catalogCompilerSettings({ MOTIS_GBFS_CATALOG_ENABLED: "true" }),
  );
  expect(
    catalogReviewInputDigests(
      {},
      null,
      catalogCompilerSettings({
        MOTIS_GBFS_CATALOG_ENABLED: "true",
        MOTIS_GBFS_CATALOG_MAX_FAILURE_RATIO: "0.9",
      }),
    ).sourcePolicyRevision,
  ).not.toBe(before.sourcePolicyRevision);
  expect(
    catalogReviewInputDigests(
      {},
      null,
      catalogCompilerSettings({ MOTIS_GBFS_CATALOG_ENABLED: "false" }),
    ).sourcePolicyRevision,
  ).not.toBe(before.sourcePolicyRevision);
});

it("bounds each full-metadata review page by bytes without omitting subsequent rows", () => {
  const oldFeeds = new Map([
    [
      "de",
      {
        sources: ["a", "b", "c"].map((name) => ({
          name,
          url: `https://old.test/${name}`,
          attribution: { text: "x".repeat(1024 * 1024) },
        })),
      },
    ],
  ]);
  const nextFeeds = new Map([
    [
      "de",
      {
        sources: ["a", "b", "c"].map((name) => ({
          name,
          url: `https://new.test/${name}`,
          attribution: { text: "x".repeat(1024 * 1024) },
        })),
      },
    ],
  ]);
  const diff = diffCatalogFeeds(oldFeeds, nextFeeds),
    first = catalogDiffPage(diff);
  expect(first.rows).toHaveLength(1);
  expect(first.nextOffset).toBe(1);
  assert.isNotNull(first.nextOffset);
  const secondChange = diff.changes[1];
  assert.isDefined(secondChange);
  expect(catalogDiffPage(diff, first.nextOffset).rows[0]?.id).toBe(secondChange.id);
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(3 * 1024 * 1024);
});

it("reviews a pinned Atlas license change even when Transitous feed JSON is unchanged", async () => {
  const oldAtlas = new Map([
    ["atlas.fixture", { sources: [{ name: "f-bus", license: { spdx_identifier: "CC0-1.0" } }] }],
  ]);
  const nextAtlas = new Map([
    [
      "atlas.fixture",
      {
        sources: [
          { name: "f-bus", license: { spdx_identifier: "CC-BY-4.0", attribution: "Operator" } },
        ],
      },
    ],
  ]);
  const feeds = new Map([["de", { sources: [{ name: "bus", "transitland-atlas-id": "f-bus" }] }]]);
  const diff = reviewCatalogPair({
    previousFeeds: feeds,
    nextFeeds: feeds,
    previousAtlas: oldAtlas,
    nextAtlas,
    previousGbfsRows: [],
    nextGbfsRows: [],
    countries: ["de"],
    quarantine: [],
    maxAdditions: 50,
  });
  expect(diff.total).toBe(1);
  const [change] = diff.changes;
  assert.isDefined(change);
  expect(change.fields).toContain("license");
  expect(change.after?.license).toEqual({
    spdx_identifier: "CC-BY-4.0",
    attribution: "Operator",
  });
  expect(diff.requiresLicenseAcknowledgment).toBe(true);
});

describe("catalog diff parity, validation and batched snapshot determinism", () => {
  function refCanonical(value: unknown, depth = 0): string {
    if (depth > 32) throw Error("Catalog metadata is too deeply nested");
    if (value === null || typeof value === "string" || typeof value === "boolean")
      return JSON.stringify(value);
    if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
    if (Array.isArray(value))
      return `[${value.map((entry) => refCanonical(entry, depth + 1)).join(",")}]`;
    if (value && typeof value === "object")
      return `{${Object.keys(value)
        .sort()
        .map(
          (key) =>
            `${JSON.stringify(key)}:${refCanonical((value as Record<string, unknown>)[key], depth + 1)}`,
        )
        .join(",")}}`;
    throw Error("Catalog metadata must be JSON");
  }

  function refDiffCatalogFeeds(
    previous: ReadonlyMap<string, TransitousFeedFile>,
    next: ReadonlyMap<string, TransitousFeedFile>,
  ) {
    const refSources = (feeds: ReadonlyMap<string, TransitousFeedFile>) => {
      const entries = new Map<
        string,
        { region: string; source: string; data: Record<string, unknown> }
      >();
      let bytes = 0;
      for (const [region, feed] of feeds) {
        if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/.test(region))
          throw Error("Invalid catalog region identity");
        const raw = refCanonical(feed);
        bytes += Buffer.byteLength(raw, "utf8");
        if (bytes > 128 * 1024 * 1024) throw Error("Catalog review exceeds its byte limit");
        for (const source of parseCatalogFeedFile(raw).sources ?? []) {
          const { name } = source;
          if (name === undefined) throw Error("Invalid or duplicate catalog source identity");
          const id = `${region}/${name}`;
          if (entries.has(id) || entries.size >= 100000)
            throw Error("Catalog review identity/entry limit");
          entries.set(id, {
            region,
            source: name,
            data: source as unknown as Record<string, unknown>,
          });
        }
      }
      return entries;
    };
    const fieldsMap = {
      endpoint: ["url", "url-override", "spec", "type", "api-key"],
      origin: ["openmapx-origin", "origin", "transitland-atlas-id", "mdb-id"],
      license: ["license"],
      attribution: ["attribution", "attributions", "credit", "credits"],
      eligibility: ["skip", "skip-reason", "policy", "eligible"],
    };
    const before = refSources(previous);
    const after = refSources(next);
    const changes: Array<Record<string, unknown>> = [];
    for (const id of [...new Set([...before.keys(), ...after.keys()])].sort()) {
      const old = before.get(id);
      const current = after.get(id);
      const a = old?.data ?? null;
      const b = current?.data ?? null;
      if (refCanonical(a) === refCanonical(b)) continue;
      const selected = current ?? old;
      if (!selected) continue;
      const fields: string[] = [];
      for (const [field, keys] of Object.entries(fieldsMap)) {
        if (keys.some((key) => refCanonical(a?.[key] ?? null) !== refCanonical(b?.[key] ?? null)))
          fields.push(field);
      }
      if (!fields.length) fields.push("metadata");
      const license = b?.license ?? a?.license;
      changes.push({
        id,
        region: selected.region,
        source: selected.source,
        change: !old ? "added" : !current ? "removed" : "changed",
        fields,
        licenseStatus:
          license &&
          typeof license === "object" &&
          !Array.isArray(license) &&
          Object.keys(license).length
            ? "declared"
            : "unknown",
        before: a,
        after: b,
      });
    }
    const addedRegions = [...next.keys()].filter((region) => !previous.has(region)).sort();
    const removedRegions = [...previous.keys()].filter((region) => !next.has(region)).sort();
    return {
      digest: createHash("sha256").update(refCanonical(changes)).digest("hex"),
      total: changes.length,
      changes,
      addedRegions,
      removedRegions,
      modifiedRegions: [
        ...new Set(
          changes
            .filter((row) => previous.has(String(row.region)) && next.has(String(row.region)))
            .map((row) => String(row.region)),
        ),
      ].sort(),
      addedSources: changes.filter((row) => row.change === "added").length,
      removedSources: changes.filter((row) => row.change === "removed").length,
      licenseChanges: changes
        .filter(
          (row) =>
            row.change === "changed" &&
            ((row.fields as string[]).includes("license") ||
              (row.fields as string[]).includes("attribution")),
        )
        .map(({ region, source }) => ({ region, source })),
      requiresLicenseAcknowledgment: changes.some(
        (row) =>
          (row.fields as string[]).includes("license") ||
          (row.fields as string[]).includes("attribution") ||
          (row.change === "added" && row.licenseStatus === "unknown"),
      ),
    };
  }

  it("matches reference diffCatalogFeeds with zero parity mismatches across edge cases", () => {
    const sharedSource = {
      name: "shared",
      url: "https://shared.test/gtfs.zip",
      license: { spdx: "CC-BY-4.0", note: 'line1\nline2 "quoted" \\ slash' },
      extra: { zero: -0, unicode: "München 🚇 東京", arr: [1, true, null, { b: 2, a: 1 }] },
    };
    const previous = new Map<string, TransitousFeedFile>([
      [
        "de",
        {
          sources: [
            sharedSource,
            {
              name: "reordered",
              url: "https://same.test",
              license: { b: 2, a: 1 },
              skip: false,
            } as never,
            {
              name: "changed-meta",
              url: "https://meta.test",
              license: {},
              custom: [1, 2, 3],
            } as never,
            {
              name: "changed-all",
              url: "https://old.test",
              origin: "old",
              license: { spdx: "CC0-1.0" },
              attribution: { text: "Old" },
              skip: false,
            } as never,
            { name: "removed-one", url: "https://gone.test" },
          ],
        },
      ],
      ["fr", { sources: [{ name: "only-before", url: "https://fr.test" }] }],
    ]);
    const next = new Map<string, TransitousFeedFile>([
      [
        "de",
        {
          sources: [
            sharedSource,
            {
              skip: false,
              license: { a: 1, b: 2 },
              url: "https://same.test",
              name: "reordered",
            } as never,
            {
              name: "changed-meta",
              url: "https://meta.test",
              license: {},
              custom: [1, 2, 4],
            } as never,
            {
              name: "changed-all",
              url: "https://new.test",
              origin: "new",
              license: { spdx: "CC-BY-4.0" },
              attribution: { text: "New" },
              skip: true,
            } as never,
            {
              name: "added-one",
              url: "https://added.test",
              extra: { negZero: -0 },
            } as never,
          ],
        },
      ],
      ["at", { sources: [{ name: "only-after", license: { name: "Open" } }] }],
    ]);

    const actual = diffCatalogFeeds(previous, next);
    const expected = refDiffCatalogFeeds(previous, next);
    expect(actual).toEqual(expected);

    // Returned before/after rows must be detached from caller inputs.
    const changedRow = actual.changes.find((row) => row.id === "de/changed-all");
    assert.isDefined(changedRow);
    const mutableAfter = next.get("de")?.sources?.[3] as Record<string, unknown>;
    mutableAfter.url = "https://mutated-after-diff.test";
    expect(changedRow.after?.url).toBe("https://new.test");
  });

  it("rejects non-finite numbers, undefined fields, deep nesting and 4 MiB feed byte limits", () => {
    const badNumber = new Map([["de", { sources: [{ name: "a", score: Number.NaN }] as never }]]);
    expect(() => diffCatalogFeeds(badNumber, new Map())).toThrow("Catalog metadata must be JSON");

    const badInf = new Map([
      ["de", { sources: [{ name: "a", score: Number.POSITIVE_INFINITY }] as never }],
    ]);
    expect(() => diffCatalogFeeds(badInf, new Map())).toThrow("Catalog metadata must be JSON");

    const badUndef = new Map([["de", { sources: [{ name: "a", extra: undefined }] as never }]]);
    expect(() => diffCatalogFeeds(badUndef, new Map())).toThrow("Catalog metadata must be JSON");

    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 34; i++) deep = { nested: deep };
    const deepFeed = new Map([["de", { sources: [{ name: "a", deep }] as never }]]);
    expect(() => diffCatalogFeeds(deepFeed, new Map())).toThrow(
      "Catalog metadata is too deeply nested",
    );

    const oversized = new Map([
      ["de", { sources: [{ name: "big", payload: "€".repeat(1_400_000) }] as never }],
    ]);
    expect(() => diffCatalogFeeds(oversized, new Map())).toThrow(
      "Catalog feed file exceeds its byte limit",
    );
  });

  it("reads catalog snapshots in bounded parallel batches with sorted insertion and error determinism", async () => {
    const sha = "b".repeat(40);
    const count = 40;
    const names = Array.from({ length: count }, (_, i) => `r${String(i).padStart(2, "0")}.json`);
    let inFlight = 0;
    let maxInFlight = 0;
    const git = async (args: string[]) => {
      if (args[0] === "ls-tree") return `${[...names].reverse().join("\0")}\0`;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const match = /r(\d+)\.json$/.exec(args[1] ?? "");
      const idx = Number(match?.[1] ?? 0);
      // Reverse completion delays within each batch so later entries finish first.
      await new Promise((r) => setTimeout(r, (count - idx) % 10));
      inFlight--;
      return JSON.stringify({ sources: [{ name: `src-${idx}` }] });
    };

    const snapshot = await readCatalogFeedSnapshot(sha, git);
    expect([...snapshot.keys()]).toEqual(names.map((name) => name.slice(0, -5)));
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(16);

    // Deterministic sorted error: r02 fails slower than r10, r02 error must still win.
    const calls: string[] = [];
    const failingGit = async (args: string[]) => {
      calls.push(args.join(" "));
      if (args[0] === "ls-tree") return `${names.join("\0")}\0`;
      if (args[1]?.endsWith("r02.json")) {
        await new Promise((r) => setTimeout(r, 15));
        throw Error("r02 failed first in sorted order");
      }
      if (args[1]?.endsWith("r10.json")) {
        await new Promise((r) => setTimeout(r, 1));
        throw Error("r10 failed faster");
      }
      return JSON.stringify({ sources: [{ name: "ok" }] });
    };
    await expect(readCatalogFeedSnapshot(sha, failingGit)).rejects.toThrow(
      "r02 failed first in sorted order",
    );
    // Must not dispatch batch 2 (r16+) after batch 1 threw.
    expect(calls.some((call) => call.includes("r16.json"))).toBe(false);

    // Invalid filename fails before any git show is called.
    const invalidCalls: string[] = [];
    await expect(
      readCatalogFeedSnapshot(sha, async (args) => {
        invalidCalls.push(args[0] ?? "");
        return "a.json\0../bad.json\0";
      }),
    ).rejects.toThrow("Invalid catalog feed filename");
    expect(invalidCalls).toEqual(["ls-tree"]);
  });

  it("reads Atlas snapshots in bounded parallel batches with duplicate-ID and byte-limit determinism", async () => {
    const sha = "c".repeat(40);
    const names = Array.from(
      { length: 35 },
      (_, i) => `feeds/op-${String(i).padStart(2, "0")}.dmfr.json`,
    );
    let inFlight = 0;
    let maxInFlight = 0;
    const snapshot = await readAtlasFeedSnapshot(sha, async (args) => {
      if (args[0] === "ls-tree") return `${[...names].reverse().join("\0")}\0`;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const match = /op-(\d+)\.dmfr\.json$/.exec(args[1] ?? "");
      const idx = Number(match?.[1] ?? 0);
      await new Promise((r) => setTimeout(r, (35 - idx) % 8));
      inFlight--;
      return JSON.stringify({
        feeds: [{ id: `f-op-${idx}`, license: { spdx_identifier: "CC-BY-4.0" } }],
      });
    });
    expect(snapshot.size).toBe(35);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(16);

    // Duplicate Atlas feed ID across files in the same batch must throw and stop further batches.
    const dupCalls: string[] = [];
    await expect(
      readAtlasFeedSnapshot(sha, async (args) => {
        dupCalls.push(args.join(" "));
        if (args[0] === "ls-tree") return `${names.join("\0")}\0`;
        return JSON.stringify({ feeds: [{ id: "f-duplicate" }] });
      }),
    ).rejects.toThrow("Invalid or duplicate Atlas feed identity");
    expect(dupCalls.some((call) => call.includes("op-16.dmfr.json"))).toBe(false);

    // Per-file byte limit in batch 1 stops batch 2 from dispatching.
    const byteCalls: string[] = [];
    await expect(
      readAtlasFeedSnapshot(sha, async (args) => {
        byteCalls.push(args.join(" "));
        if (args[0] === "ls-tree") return `${names.join("\0")}\0`;
        if (args[1]?.endsWith("op-03.dmfr.json")) return "x".repeat(4 * 1024 * 1024 + 1);
        return JSON.stringify({ feeds: [{ id: `f-${args[1]}` }] });
      }),
    ).rejects.toThrow("Atlas review exceeds its byte limit");
    expect(byteCalls.some((call) => call.includes("op-16.dmfr.json"))).toBe(false);
  });

  it("preserves own __proto__ properties from JSON.parse without mutating prototypes or omitting digest inputs", () => {
    const beforeFeed = parseCatalogFeedFile(
      '{"sources":[{"name":"proto-feed","__proto__":{"version":1},"license":{"__proto__":{"spdx":"CC0-1.0"}}}]}',
    );
    const afterFeed = parseCatalogFeedFile(
      '{"sources":[{"name":"proto-feed","__proto__":{"version":2},"license":{"__proto__":{"spdx":"CC-BY-4.0"}}}]}',
    );
    const altAfterFeed = parseCatalogFeedFile(
      '{"sources":[{"name":"proto-feed","__proto__":{"version":3},"license":{"__proto__":{"spdx":"CC-BY-4.0"}}}]}',
    );

    const review = diffCatalogFeeds(new Map([["de", beforeFeed]]), new Map([["de", afterFeed]]));
    const altReview = diffCatalogFeeds(
      new Map([["de", beforeFeed]]),
      new Map([["de", altAfterFeed]]),
    );

    expect(review.total).toBe(1);
    const [change] = review.changes;
    assert.isDefined(change);
    assert.isNotNull(change.before);
    assert.isNotNull(change.after);
    expect(change.fields).toContain("license");

    expect(Object.getPrototypeOf(change.before)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(change.after)).toBe(Object.prototype);
    expect(Object.hasOwn(change.before, "__proto__")).toBe(true);
    expect(Object.hasOwn(change.after, "__proto__")).toBe(true);
    expect(change.before["__proto__"]).toEqual({ version: 1 });
    expect(change.after["__proto__"]).toEqual({ version: 2 });

    const afterLicense = change.after.license as Record<string, unknown>;
    expect(Object.getPrototypeOf(afterLicense)).toBe(Object.prototype);
    expect(Object.hasOwn(afterLicense, "__proto__")).toBe(true);
    expect(afterLicense["__proto__"]).toEqual({ spdx: "CC-BY-4.0" });

    // Canonical digest must be sensitive to changes under own "__proto__".
    expect(review.digest).not.toBe(altReview.digest);
    expect(review.digest).toBe(
      refDiffCatalogFeeds(new Map([["de", beforeFeed]]), new Map([["de", afterFeed]])).digest,
    );

    // Ensure Object.prototype was not polluted.
    expect("version" in {}).toBe(false);
    expect("spdx" in {}).toBe(false);
  });
});
