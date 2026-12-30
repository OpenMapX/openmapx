type Miss = "invalid_row" | "missing_way" | "no_directed_edge" | "unverified_link" | "multiple";

/** A station number exists only within this CSV. Keep it inside the worker. */
export interface SpeedContribution {
  source: string;
  sites: number[];
  miss: Miss | null;
  resolved: boolean;
  applied: boolean;
}

export interface SpeedCoverage {
  asOf: string | null;
  unattributedRows: number;
  bySource: {
    source: string;
    received: number;
    matched: number;
    unmatched: Partial<Record<Miss, number>>;
    resolved: number;
    applied: number;
    appliedEdges: number;
  }[];
}

// Limit the additional worker memory and the size of the private evidence
// file independently of the CSV byte limit. Never use a feed label as a key
// in a plain object, or let a diagnostic decide which edges to route on.
const MAX_SOURCES = 128;
const MAX_SITE_REFERENCES = 500_000;
const MAX_FIELD_LENGTH = 16_384;
const SOURCE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export class SpeedCoverageTracker {
  private readonly sources = new Map<string, SpeedContribution[]>();
  private readonly edges = new Map<string, number>();
  private remaining = MAX_SITE_REFERENCES;
  private refresh: number | undefined;
  private attributedRows = 0;

  read(field: string): SpeedContribution | undefined {
    if (!field || field.length > MAX_FIELD_LENGTH || !this.remaining) return;
    const [source, time, sites, extra] = field.split(":", 4);
    if (
      !source ||
      source.length > 128 ||
      !SOURCE.test(source) ||
      !time ||
      !/^\d{1,15}$/.test(time) ||
      !sites ||
      extra !== undefined
    )
      return;
    const refresh = Number(time);
    if (this.refresh !== undefined && this.refresh !== refresh) return;
    const existing = this.sources.get(source);
    if (!existing && this.sources.size >= MAX_SOURCES) return;
    const ids = sites.split(";", this.remaining + 1);
    if (ids.length > this.remaining || !ids.every((id) => /^[1-9]\d{0,8}$/.test(id))) return;
    this.refresh = refresh;
    this.remaining -= ids.length;
    this.attributedRows++;
    const contribution: SpeedContribution = {
      source,
      sites: ids.map(Number),
      miss: "invalid_row",
      resolved: false,
      applied: false,
    };
    if (existing) existing.push(contribution);
    else this.sources.set(source, [contribution]);
    return contribution;
  }

  /** A shared edge credits every contributing station but counts once per source. */
  appliedEdge(row: SpeedContribution, seen?: Set<string>): void {
    row.applied = true;
    if (seen?.has(row.source)) return;
    seen?.add(row.source);
    this.edges.set(row.source, (this.edges.get(row.source) ?? 0) + 1);
  }

  /** Reduce once after commit, never once per (edge, station) pair. */
  finish(total: number): SpeedCoverage {
    const bySource: SpeedCoverage["bySource"] = [];
    for (const [source, rows] of this.sources) {
      // A site may enter several rows. Count its furthest successful stage.
      const stages = new Map<number, Miss | "matched" | "resolved" | "applied">();
      for (const row of rows) {
        const stage = row.applied ? "applied" : row.resolved ? "resolved" : (row.miss ?? "matched");
        for (const site of row.sites) {
          const previous = stages.get(site);
          if (previous === "applied" || previous === stage) continue;
          if (stage === "applied" || stage === "resolved" || !previous) stages.set(site, stage);
          else if (previous !== "resolved" && previous !== "matched") {
            stages.set(site, stage === "matched" ? "matched" : "multiple");
          }
        }
      }
      let matched = 0,
        resolved = 0,
        applied = 0;
      const unmatched: Partial<Record<Miss, number>> = {};
      for (const stage of stages.values()) {
        if (stage === "applied") applied++;
        if (stage === "applied" || stage === "resolved") resolved++;
        if (stage === "applied" || stage === "resolved" || stage === "matched") matched++;
        else unmatched[stage] = (unmatched[stage] ?? 0) + 1;
      }
      bySource.push({
        source,
        received: stages.size,
        matched,
        unmatched,
        resolved,
        applied,
        appliedEdges: this.edges.get(source) ?? 0,
      });
    }
    bySource.sort((a, b) => a.source.localeCompare(b.source));
    return {
      asOf: this.refresh === undefined ? null : new Date(this.refresh).toISOString(),
      unattributedRows: total - this.attributedRows,
      bySource,
    };
  }
}
