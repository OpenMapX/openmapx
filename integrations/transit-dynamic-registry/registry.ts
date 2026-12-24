import type { BBox } from "@openmapx/core";
import { coreLog } from "@openmapx/core";
import { coverageOverlaps } from "@openmapx/integration-framework";
import { TRANSPORT_APIS_COMMIT } from "./pin";
import type { ProtocolType, RegistryEntry } from "./registry-types";

/** Hand-crafted provider equivalents — suppress these dynamic entries */
const SUPPRESSED_IDS = new Set([
  "de/db-hafas-mgate",
  "be/nmbs-sncb-hafas-mgate",
  "ch/sbb-cff-ffs-hafas-mgate",
  "ch/bls-hafas-mgate",
  "ch/zvv-hafas-mgate",
  "ch/tpg-hafas-mgate",
  "us/mbta-otp",
  "no/entur-otp",
]);

/**
 * Catalogue entries whose endpoint does not serve their area. One that is gone
 * fails every request, which would mark every board there as possibly missing
 * departures. Checked 2026-12-24.
 */
const UNSERVED_IDS = new Set([
  "at/ivb-hafas-mgate", // answers "not found"; VVT covers Innsbruck
  "de/db-regio-hafas-mgate", // bnav.hafas.de no longer resolves
  "de/hvv-hafas-mgate", // hvv-app.hafas.de no longer resolves
  "de/mobil-nrw-hafas-mgate", // nrw.hafas.de no longer resolves
  "de/vrn-hafas-mgate", // vrn.hafas.de no longer resolves
  "us/cmta-hafas-mgate", // capmetro.hafas.cloud no longer resolves
  "us/dart-hafas-mgate", // listed for Dallas, answers for DART in Des Moines
]);

/** Protocols we currently have adapters for */
const SUPPORTED_ADAPTER_PROTOCOLS = new Set<ProtocolType>(["hafasMgate", "otpGraphQl"]);

export class RegistryManager {
  private entries: RegistryEntry[] = [];
  private byPrefix = new Map<string, RegistryEntry>();
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private refreshOwners = new Set<symbol>();
  private _initialized = false;

  /** `fetchEntries` loads the catalog; a replacement registry brings its own. */
  constructor(private fetchEntries: () => Promise<RegistryEntry[]>) {}

  get initialized(): boolean {
    return this._initialized;
  }

  get entryCount(): number {
    return this.entries.length;
  }

  async initialize(
    fetchEntries: () => Promise<RegistryEntry[]> = this.fetchEntries,
  ): Promise<void> {
    const all = await fetchEntries();
    this.index(all);
    this._initialized = true;
    coreLog.info(
      `[transit-registry] Loaded ${this.entries.length} dynamic providers (${all.length} total, ${all.length - this.entries.length} suppressed/unsupported, transport-apis @ ${TRANSPORT_APIS_COMMIT.slice(0, 12)})`,
    );
  }

  private index(all: RegistryEntry[]): void {
    // Filter out suppressed entries and protocols without adapters
    const usable = all.filter(
      (e) =>
        !SUPPRESSED_IDS.has(e.id) &&
        !UNSERVED_IDS.has(e.id) &&
        SUPPORTED_ADAPTER_PROTOCOLS.has(e.protocol),
    );

    // Check for prefix collisions
    const seen = new Map<string, string>();
    const deduped: RegistryEntry[] = [];
    for (const entry of usable) {
      const existing = seen.get(entry.prefix);
      if (existing) {
        coreLog.warn(
          `[transit-registry] Prefix collision: "${entry.prefix}" used by ${existing} and ${entry.id}, keeping first`,
        );
        continue;
      }
      seen.set(entry.prefix, entry.id);
      deduped.push(entry);
    }

    this.entries = deduped;
    this.byPrefix.clear();
    for (const entry of this.entries) {
      this.byPrefix.set(entry.prefix, entry);
    }
  }

  startRefresh(): () => void {
    const owner = Symbol("transit-registry-refresh-owner");
    this.refreshOwners.add(owner);
    // Refresh every 24 hours
    if (!this.refreshTimer) {
      this.refreshTimer = setInterval(
        async () => {
          try {
            const all = await this.fetchEntries();
            this.index(all);
            coreLog.info(`[transit-registry] Refreshed: ${this.entries.length} dynamic providers`);
          } catch (err) {
            coreLog.warn("[transit-registry] Refresh failed:", err);
          }
        },
        24 * 60 * 60 * 1000,
      );
      // Don't keep the process alive just for this timer
      this.refreshTimer.unref?.();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.refreshOwners.delete(owner);
      if (this.refreshOwners.size === 0) this.stopRefreshTimer();
    };
  }

  stopRefresh(): void {
    this.refreshOwners.clear();
    this.stopRefreshTimer();
  }

  replaceWith(next: RegistryManager): void {
    this.fetchEntries = next.fetchEntries;
    this.entries = next.entries;
    this.byPrefix = new Map(next.byPrefix);
    this._initialized = next._initialized;
  }

  private stopRefreshTimer(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  /** Find all dynamic providers whose coverage overlaps the given bbox */
  findProviders(bbox: BBox): RegistryEntry[] {
    return this.entries.filter((e) => coverageOverlaps(bbox, e.coverage.bbox));
  }

  /** Find a provider by its stop-ID prefix (e.g. "oebb:") */
  findByPrefix(prefix: string): RegistryEntry | null {
    return this.byPrefix.get(prefix) ?? null;
  }

  /** Detached setup-owned full entries: refreshes cannot retarget active clients or receipts. */
  snapshotEntries(): RegistryEntry[] {
    const freeze = <T>(value: T): T => {
      if (value && typeof value === "object") {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
      }
      return value;
    };
    return structuredClone(this.entries).map(freeze);
  }

  /** Get all loaded entries (for debug endpoint and attribution wiring) */
  listEntries(): Array<{
    id: string;
    slug: string;
    prefix: string;
    name: string;
    protocol: ProtocolType;
    bbox: BBox;
    attribution?: RegistryEntry["attribution"];
  }> {
    return this.entries.map((e) => ({
      id: e.id,
      slug: e.slug,
      prefix: e.prefix,
      name: e.name,
      protocol: e.protocol,
      bbox: e.coverage.bbox,
      attribution: e.attribution,
    }));
  }

  /** Get slug → { label, url } for every loaded dynamic provider. */
  listProviders(): Array<{ slug: string; label: string; url: string }> {
    return this.entries.map((e) => ({
      slug: e.slug,
      label: e.attribution?.name ?? e.name,
      url: e.attribution?.homepage ?? "",
    }));
  }
}

/** The active generation's registry; empty until a generation replaces it. */
export const registry = new RegistryManager(async () => []);
