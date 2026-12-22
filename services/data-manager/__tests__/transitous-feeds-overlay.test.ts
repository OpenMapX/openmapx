import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, assert, describe, expect, it } from "vitest";
import {
  applyFeedOverlay,
  type FeedFile,
  materializeFeedOverlayForRun,
  parseFeedOverlay,
  readFeedOverlay,
  writeFeedOverlayAtomic,
} from "../src/jobs/transitous-feeds-overlay.js";

let tmp: string | undefined;

afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

function validOverlay() {
  return {
    version: 1 as const,
    sources: [
      {
        spec: "gtfs" as const,
        type: "http" as const,
        region: "de",
        name: "operator-feed",
        url: "https://operator.example/feed.zip",
        origin: "operator" as const,
        license: {
          spdxIdentifier: "CC-BY-4.0",
          attribution: "Example transport authority",
        },
      },
    ],
    patches: [{ sourceId: "catalog:de:vbb", skip: true }],
    quarantine: [],
  };
}

describe("version 3 feed overlay", () => {
  it("returns null when the overlay file is missing", () => {
    tmp = mkdtempSync(join(tmpdir(), "openmapx-overlay-"));
    expect(readFeedOverlay(join(tmp, "missing.json"))).toBeNull();
  });

  it("strictly rejects a version 2 overlay", () => {
    expect(() => parseFeedOverlay({ schemaVersion: 2, additions: [], patches: [] })).toThrow(
      /unsupported version/,
    );
  });

  it.each([
    ["unsafe name", { name: "not_safe" }, /name must match/],
    ["embedded credentials", { url: "https://user:secret@example.test/feed.zip" }, /credentials/],
    ["missing license identity", { license: { attribution: "Authority" } }, /requires/],
  ])("rejects %s", (_label, patch, expected) => {
    const overlay = validOverlay();
    const [source] = overlay.sources;
    assert.isDefined(source);
    Object.assign(source, patch);
    expect(() => parseFeedOverlay(overlay)).toThrow(expected);
  });

  it.each([
    ["identity", { url: "https://other.example/feed.zip" }, /duplicate sourceId/],
    [
      "name",
      { name: "OPERATOR-FEED", url: "https://other.example/feed.zip" },
      /duplicate source name/,
    ],
    ["URL", { name: "other" }, /duplicate source URL/],
  ])("rejects duplicate normalized %s independently", (_label, patch, expected) => {
    const overlay = validOverlay();
    const [source] = overlay.sources;
    assert.isDefined(source);
    overlay.sources.push({ ...source, ...patch });
    expect(() => parseFeedOverlay(overlay)).toThrow(expected);
  });

  it("writes a validated overlay atomically without leaving temporary files", () => {
    tmp = mkdtempSync(join(tmpdir(), "openmapx-overlay-"));
    const path = join(tmp, "feeds-overlay.json");
    writeFeedOverlayAtomic(path, validOverlay());
    expect(readFeedOverlay(path)).toEqual(validOverlay());
    expect(readdirSync(tmp)).toEqual(["feeds-overlay.json"]);
  });

  it("does not replace the existing file when validation fails", () => {
    tmp = mkdtempSync(join(tmpdir(), "openmapx-overlay-"));
    const path = join(tmp, "feeds-overlay.json");
    writeFileSync(path, "unchanged\n");
    expect(() =>
      writeFeedOverlayAtomic(path, { ...validOverlay(), version: 2 } as never),
    ).toThrow();
    expect(readFileSync(path, "utf-8")).toBe("unchanged\n");
  });

  it("cleans up its temporary file when the atomic rename fails", () => {
    tmp = mkdtempSync(join(tmpdir(), "openmapx-overlay-"));
    const path = join(tmp, "feeds-overlay.json");
    mkdirSync(path);
    expect(() => writeFeedOverlayAtomic(path, validOverlay())).toThrow();
    expect(readdirSync(tmp)).toEqual(["feeds-overlay.json"]);
  });
});

describe("applyFeedOverlay", () => {
  it("materializes operator sources as run-bound relay URLs before touching the catalog", () => {
    const registrations: Array<Record<string, unknown>> = [];
    const overlay = parseFeedOverlay(validOverlay());
    const materialized = materializeFeedOverlayForRun(overlay, {
      runId: "run-a",
      register: (source) => {
        registrations.push(source);
        return new URL("http://127.0.0.1:4000/internal/transit/operator-feed/fixture-handle");
      },
    });

    expect(registrations).toEqual([
      expect.objectContaining({
        runId: "run-a",
        sourceId: "operator:de:operator-feed",
        remoteUrl: new URL("https://operator.example/feed.zip"),
      }),
    ]);
    expect(materialized.sources[0]).toMatchObject({
      url: "http://127.0.0.1:4000/internal/transit/operator-feed/fixture-handle",
    });
    expect(JSON.stringify(materialized)).not.toContain("operator.example");
    expect(overlay.sources[0]?.url).toBe("https://operator.example/feed.zip");
  });

  it("disables all realtime companions sharing the timetable identity", () => {
    const feeds: FeedFile[] = [
      {
        region: "de",
        sources: [
          { name: "vbb", type: "http" },
          { name: "vbb", type: "url", spec: "gtfs-rt" },
          { name: "vbb", type: "url", spec: "siri" },
          { name: "different", type: "http" },
        ],
      },
    ];
    const result = applyFeedOverlay(feeds, { ...validOverlay(), sources: [] });
    expect(result).toMatchObject({ applied: 1, unmatched: [] });
    expect(feeds[0]?.sources?.filter((s) => !s.skip).map((s) => s.name)).toEqual(["different"]);
  });

  it("does not enable upstream-disabled realtime when enabling the timetable", () => {
    const feeds: FeedFile[] = [
      {
        region: "de",
        sources: [
          { name: "vbb", type: "http", skip: true },
          { name: "vbb", type: "url", spec: "gtfs-rt", skip: true },
        ],
      },
    ];
    applyFeedOverlay(feeds, {
      ...validOverlay(),
      sources: [],
      patches: [{ sourceId: "catalog:de:vbb", skip: false }],
    });
    expect(feeds[0]?.sources?.map((s) => s.skip)).toEqual([false, true]);
  });

  it("adds an operator source and disables a catalog source by canonical identity", () => {
    const feeds: FeedFile[] = [
      {
        region: "de",
        sources: [{ name: "vbb", spec: "gtfs", type: "http", url: "https://vbb.example/feed.zip" }],
      },
    ];
    const result = applyFeedOverlay(feeds, parseFeedOverlay(validOverlay()));
    expect(result).toMatchObject({ applied: 1, added: 1, quarantined: 0, unmatched: [] });
    expect(feeds[0]?.sources).toEqual([
      expect.objectContaining({
        name: "operator-feed",
        "openmapx-origin": "operator",
        "openmapx-source-id": "operator:de:operator-feed",
        license: {
          "spdx-identifier": "CC-BY-4.0",
          "attribution-text": "Example transport authority",
        },
      }),
      expect.objectContaining({ name: "vbb", skip: true }),
    ]);
  });

  it.each([
    [
      "identity",
      { name: "other", url: "https://other.example/feed.zip" },
      "operator:de:operator-feed",
    ],
    ["name", { name: "operator-feed", url: "https://other.example/feed.zip" }, undefined],
    ["URL", { name: "other", url: "https://operator.example/feed.zip" }, undefined],
  ])("rejects a pinned-catalog %s collision", (_label, catalog, sourceId) => {
    const feeds: FeedFile[] = [
      {
        region: "de",
        sources: [
          {
            ...catalog,
            ...(sourceId ? { "openmapx-source-id": sourceId } : {}),
          },
        ],
      },
    ];
    expect(() => applyFeedOverlay(feeds, parseFeedOverlay(validOverlay()))).toThrow(/collides/);
  });

  it("preserves GBFS quarantine semantics", () => {
    const feeds: FeedFile[] = [{ region: "de", sources: [] }];
    const overlay = parseFeedOverlay({
      version: 1,
      sources: [
        {
          spec: "gbfs",
          type: "url",
          region: "de",
          name: "bikes",
          url: "https://example.test/gbfs.json",
          sourceId: "gbfs:de:bikes",
        },
      ],
      patches: [],
      quarantine: [
        {
          sourceId: "gbfs:de:bikes",
          reason: "invalid",
          firstSeen: "2026-01-01T00:00:00Z",
          lastChecked: "2026-01-02T00:00:00Z",
        },
      ],
    });
    expect(applyFeedOverlay(feeds, overlay)).toMatchObject({ added: 0, quarantined: 1 });
    expect(feeds[0]?.sources).toEqual([]);
  });
});
