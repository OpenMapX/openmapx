import type { Attribution } from "@openmapx/integration-framework";
import { readCapturedContributors } from "@openmapx/mobility-core/contributors";
import type { CellResponse, CoverageResponse, WireAsset } from "../wire";
import { cellsInArea, eligible } from "./area";

type Box = [number, number, number, number];

export interface Candidate {
  asset: WireAsset;
  receipts: Attribution[];
}

const ROUTE = "/api/integrations/landmark-models";
const COVERAGE_MAX_AGE_MS = 5 * 60_000;
// Hold two maximum-size areas for the journey.
const MAX_CACHED_CELLS = 128;

export interface CandidateResult {
  candidates: Candidate[];
  complete: boolean;
}

/**
 * The browser's view of the merged landmark catalogue: coverage, then the
 * z12 cells of the area being looked at. Cell URLs carry the coverage
 * revision so each revision has its own cache entry; a cell that answers with
 * another revision (a different API replica, a refresh in between) is used
 * for that one answer and the coverage is fetched again from the network.
 * Only cells of the current coverage revision are kept.
 */
export class LandmarkCatalogue {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private coverage: { value: CoverageResponse; at: number } | null = null;
  private pendingCoverage: Promise<CoverageResponse> | null = null;
  private readonly cells = new Map<string, Candidate[]>();

  constructor(
    private readonly options: { apiUrl: string; fetch?: typeof fetch; now?: () => number },
  ) {
    this.fetchImpl = options.fetch ?? ((...args) => fetch(...args));
    this.now = options.now ?? Date.now;
  }

  async ensureCoverage(maxAgeMs = COVERAGE_MAX_AGE_MS): Promise<CoverageResponse> {
    if (this.coverage && this.now() - this.coverage.at < maxAgeMs) return this.coverage.value;
    return this.loadCoverage();
  }

  private loadCoverage(reload = false): Promise<CoverageResponse> {
    this.pendingCoverage ??= (async () => {
      try {
        const response = await this.fetchImpl(
          `${this.options.apiUrl}${ROUTE}/coverage`,
          reload ? { cache: "reload" } : {},
        );
        if (!response.ok) throw new Error(`Landmark coverage answered ${response.status}`);
        const value = (await response.json()) as CoverageResponse;
        if (this.coverage?.value.revision !== value.revision) this.cells.clear();
        this.coverage = { value, at: this.now() };
        return value;
      } finally {
        this.pendingCoverage = null;
      }
    })();
    return this.pendingCoverage;
  }

  private remember(cell: string, candidates: Candidate[]): void {
    this.cells.delete(cell);
    this.cells.set(cell, candidates);
    if (this.cells.size > MAX_CACHED_CELLS)
      this.cells.delete(this.cells.keys().next().value as string);
  }

  private async readCell(cell: string, revision: string, signal: AbortSignal) {
    try {
      // A cell shows which area was viewed, so only the service worker may keep
      // it: that copy follows the recent-map-data setting and can be cleared.
      const response = await this.fetchImpl(
        `${this.options.apiUrl}${ROUTE}/cells/${cell}?r=${encodeURIComponent(revision)}`,
        { signal, cache: "no-store" },
      );
      signal.throwIfAborted();
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      const body = (await response.json()) as CellResponse;
      signal.throwIfAborted();
      const receipts = body.receipts.map((receipt) => readCapturedContributors([receipt])?.[0]);
      const candidates = body.assets.map((asset) => ({
        asset,
        receipts: asset.receipts.flatMap((index) => {
          const receipt = receipts[index];
          return receipt ? [receipt] : [];
        }),
      }));
      return { revision: body.revision, candidates };
    } catch {
      // A broken connection or unreadable cell leaves other cells usable.
      signal.throwIfAborted();
      return null;
    }
  }

  /** Assets inside an area that show at this zoom, nearest to its centre first. */
  async candidates(area: Box, zoom: number, signal: AbortSignal): Promise<CandidateResult> {
    const coverage = await this.ensureCoverage();
    signal.throwIfAborted();
    const needed = cellsInArea(area, new Set(coverage.occupied));
    const answer = new Map<string, Candidate[]>();
    let stale = false;
    const fetched = new Map<string, { revision: string; candidates: Candidate[] }>();
    for (const cell of needed) {
      const cached = this.cells.get(cell);
      if (cached) {
        this.remember(cell, cached);
        answer.set(cell, cached);
      }
    }
    for (const cell of needed) {
      if (answer.has(cell)) continue;
      const result = await this.readCell(cell, coverage.revision, signal);
      signal.throwIfAborted();
      if (!result) continue;
      const { candidates, revision } = result;
      answer.set(cell, candidates);
      fetched.set(cell, result);
      if (revision === coverage.revision) this.remember(cell, candidates);
      else stale = true;
    }
    if (stale) {
      const current = await this.loadCoverage(true);
      signal.throwIfAborted();
      // Fresh answers of the new revision are kept; the rest are used once.
      for (const [cell, answer] of fetched)
        if (answer.revision === current.revision) this.remember(cell, answer.candidates);
    }

    const [west, south, east, north] = area;
    const center = [(west + east) / 2, (south + north) / 2] as const;
    const byId = new Map<string, Candidate>();
    for (const cell of needed) {
      for (const candidate of answer.get(cell) ?? []) {
        if (!eligible(candidate.asset, area, zoom)) continue;
        byId.set(candidate.asset.id, candidate);
      }
    }
    const distance = (asset: WireAsset) =>
      Math.hypot(asset.anchor[0] - center[0], asset.anchor[1] - center[1]);
    return {
      candidates: [...byId.values()].sort((a, b) => distance(a.asset) - distance(b.asset)),
      complete: coverage.complete && !stale && answer.size === needed.length,
    };
  }
}
