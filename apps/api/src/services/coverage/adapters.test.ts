import type { DataManagerCoverageEvidencePage } from "@openmapx/core/data-manager-contracts";
import { DataManagerHttpError } from "@openmapx/core/data-manager-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDataManagerEvidenceReader,
  DataManagerEvidenceUnavailableError,
  readDataManagerEvidence,
} from "./adapters";

const headers = { "cache-control": "private, no-store", pragma: "no-cache" };
function page(snapshotId: string, hasMore = false) {
  return {
    schemaVersion: 1,
    snapshotId,
    generatedAt: "2026-10-19T00:00:00.000Z",
    evaluatedAt: "2026-10-19T00:00:00.000Z",
    collectionStatus: "complete",
    authorities: [],
    warnings: [],
    regions: [],
    evidence: [],
    rights: [],
    total: 0,
    retainedTotal: 0,
    truncated: false,
    unassignedSourceCount: 0,
    pagination: { offset: 0, limit: 100, total: 0, hasMore, snapshotId },
  };
}

function makeEvidencePage(
  snapshotId: string,
  offset: number,
  total: number,
  count: number,
  hasMore: boolean,
  overrides: Partial<DataManagerCoverageEvidencePage> = {},
): DataManagerCoverageEvidencePage {
  const evidence = Array.from({ length: count }, (_, idx) => ({
    key: `ev-${String(offset + idx).padStart(5, "0")}`,
    sourceId: "osm",
    kind: "tile",
  })) as unknown as DataManagerCoverageEvidencePage["evidence"];
  return {
    schemaVersion: 1,
    snapshotId,
    generatedAt: "2026-10-19T00:00:00.000Z",
    evaluatedAt: `2026-10-19T00:00:${String(Math.floor(offset / 100) % 60).padStart(2, "0")}.000Z`,
    collectionStatus: "complete",
    authorities: [],
    warnings: offset === 0 ? ["declared_only"] : offset === 1900 ? ["version_unverified"] : [],
    regions: [],
    evidence,
    rights: [],
    total,
    retainedTotal: total,
    truncated: false,
    unassignedSourceCount: 0,
    pagination: { offset, limit: 100, total, hasMore, snapshotId },
    ...overrides,
  };
}
afterEach(() => vi.restoreAllMocks());

describe("generated data-manager evidence acquisition", () => {
  it("retries an expired immutable revision once and sends the service credential", async () => {
    const urls: string[] = [];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      urls.push(String(input));
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
      expect(init?.redirect).toBe("error");
      if (urls.length === 1) return Response.json(page("expired", true), { headers });
      if (urls.length === 2)
        return Response.json(
          { error: "Coverage snapshot expired", code: "SNAPSHOT_EXPIRED" },
          { status: 409, headers },
        );
      return Response.json(page("current"), { headers });
    });
    const reader = createDataManagerEvidenceReader({
      baseUrl: "https://dm.example.test",
      authToken: "secret",
    });
    await expect(reader.read()).resolves.toMatchObject({ snapshotId: "current", rights: [] });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(urls[1]).toContain("snapshotId=expired");
    expect(urls[2]).not.toContain("snapshotId=");
  });
  it("does not manufacture an available snapshot from malformed success", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}, { headers }));
    const reader = createDataManagerEvidenceReader({ baseUrl: "https://dm.example.test" });
    await expect(reader.read()).rejects.toMatchObject({
      name: "DataManagerEvidenceUnavailableError",
    });
  });
  it("bounds expired-revision retries and retains the checked HTTP status", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        Response.json(
          { error: "Coverage snapshot expired", code: "SNAPSHOT_EXPIRED" },
          { status: 409, headers },
        ),
      );
    const reader = createDataManagerEvidenceReader({ baseUrl: "https://dm.example.test" });
    await expect(reader.read()).rejects.toMatchObject({
      name: "DataManagerEvidenceUnavailableError",
      status: 409,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("fetches continuation pages in bounded parallel waves while preserving page order", async () => {
    const total = 2_000;
    let inFlight = 0;
    let maxInFlight = 0;
    let requests = 0;
    const snapshot = await readDataManagerEvidence({
      async coverageEvidence(query = {}) {
        requests++;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        const offset = query.offset ?? 0;
        const count = Math.min(100, Math.max(0, total - offset));
        return makeEvidencePage("snap-20", offset, total, count, offset + count < total);
      },
    });
    expect(requests).toBe(20);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(8);
    expect(snapshot.evidence).toHaveLength(total);
    expect(snapshot.evaluatedAt).toBe("2026-10-19T00:00:19.000Z");
    expect(snapshot.warnings).toEqual(["declared_only", "version_unverified"]);
  });

  it("retries once on mid-wave revision change or 409 error", async () => {
    let attempt = 0;
    const snapshot = await readDataManagerEvidence({
      async coverageEvidence(query = {}) {
        const offset = query.offset ?? 0;
        if (!query.snapshotId) {
          attempt++;
          return makeEvidencePage(`rev-${attempt}`, 0, 300, 100, true);
        }
        if (attempt === 1 && offset === 200) {
          return makeEvidencePage("rev-other", 200, 300, 100, false);
        }
        return makeEvidencePage(query.snapshotId, offset, 300, 100, offset + 100 < 300);
      },
    });
    expect(attempt).toBe(2);
    expect(snapshot.snapshotId).toBe("rev-2");
    expect(snapshot.evidence).toHaveLength(300);

    let retry409Attempt = 0;
    const retried = await readDataManagerEvidence({
      async coverageEvidence(query = {}) {
        const offset = query.offset ?? 0;
        if (!query.snapshotId) {
          retry409Attempt++;
          return makeEvidencePage(`r409-${retry409Attempt}`, 0, 300, 100, true);
        }
        if (retry409Attempt === 1 && offset === 100) {
          throw new DataManagerHttpError("expired", 409, "SNAPSHOT_EXPIRED");
        }
        return makeEvidencePage(query.snapshotId, offset, 300, 100, offset + 100 < 300);
      },
    });
    expect(retry409Attempt).toBe(2);
    expect(retried.snapshotId).toBe("r409-2");
    expect(retried.evidence).toHaveLength(300);
  });

  it("falls back seamlessly to sequential reads on non-uniform page sizes", async () => {
    const chunkSizes: Record<number, number> = { 0: 100, 100: 35, 135: 65, 200: 50 };
    const snapshot = await readDataManagerEvidence({
      async coverageEvidence(query = {}) {
        const offset = query.offset ?? 0;
        const count = chunkSizes[offset] ?? 0;
        return makeEvidencePage("non-uniform", offset, 250, count, offset + count < 250);
      },
    });
    expect(snapshot.evidence).toHaveLength(250);
    expect(snapshot.evidence[0]?.key).toBe("ev-00000");
    expect(snapshot.evidence[249]?.key).toBe("ev-00249");
  });

  it("rejects empty continuation pages without retrying and enforces the page limit", async () => {
    let emptyCalls = 0;
    await expect(
      readDataManagerEvidence({
        async coverageEvidence(query = {}) {
          emptyCalls++;
          const offset = query.offset ?? 0;
          if (offset === 0) return makeEvidencePage("empty-cont", 0, 300, 100, true);
          return makeEvidencePage("empty-cont", offset, 300, 0, true);
        },
      }),
    ).rejects.toMatchObject({
      name: DataManagerEvidenceUnavailableError.name,
      message: "empty continuation page",
    });
    expect(emptyCalls).toBe(3); // page 1 + wave of 2 expected pages (no retry)

    await expect(
      readDataManagerEvidence({
        async coverageEvidence(query = {}) {
          const offset = query.offset ?? 0;
          return makeEvidencePage("too-many", offset, 10_500, 100, offset + 100 < 10_500);
        },
      }),
    ).rejects.toMatchObject({
      name: DataManagerEvidenceUnavailableError.name,
      message: "data-manager evidence page limit exceeded",
    });
  });

  it("plans continuation offsets from retainedTotal on truncated snapshots", async () => {
    const requestedOffsets: Array<number | undefined> = [];
    const snapshot = await readDataManagerEvidence({
      async coverageEvidence(query = {}) {
        requestedOffsets.push(query.offset);
        const offset = query.offset ?? 0;
        const count = offset === 0 ? 100 : offset === 100 ? 50 : 0;
        const hasMore = offset === 0;
        return makeEvidencePage("truncated-snap", offset, 10_000, count, hasMore, {
          retainedTotal: 150,
          truncated: true,
        });
      },
    });
    expect(requestedOffsets).toEqual([undefined, 100]);
    expect(snapshot.evidence).toHaveLength(150);
    expect(snapshot.total).toBe(10_000);
    expect(snapshot.retainedTotal).toBe(150);
    expect(snapshot.truncated).toBe(true);
  });
});
