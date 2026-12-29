import type { BBox, DataSourcePartialReason } from "@openmapx/core";
import type { HostIntegrationContext, Logger } from "./context";
import type { ProviderDomain } from "./contracts/provider-shapes";
import { collectOrderedProviders } from "./provider-order";
import { describeThrown } from "./thrown";

/** Records each provider's failures, so an outage is logged when it starts and when it ends. */
export interface ProviderOutages {
  failed(providerId: string, operation: string, err: unknown): void;
  succeeded(providerId: string): void;
}

/**
 * Logs a provider's failures once per outage: a warning when it starts
 * failing or fails for a new reason, a debug line while it keeps failing for
 * the same one, and one line when it answers again. A wrong token or an
 * outage would otherwise warn at every search.
 */
export function createProviderOutages(log: Logger, logPrefix: string): ProviderOutages {
  const failing = new Map<string, string>();
  return {
    failed(providerId, operation, err) {
      const reason = describeThrown(err);
      if (failing.get(providerId) === reason) {
        log.debug(`[${logPrefix}] provider ${providerId} failed ${operation} again: ${reason}`);
        return;
      }
      failing.set(providerId, reason);
      log.warn(`[${logPrefix}] provider ${providerId} failed ${operation}: ${reason}`);
    },
    succeeded(providerId) {
      if (failing.delete(providerId)) log.info(`[${logPrefix}] provider ${providerId} recovered`);
    },
  };
}

/** What every provider of a collection has: an id and, optionally, the area it covers. */
export interface CollectionProvider {
  readonly id: string;
  readonly coverage?: { bbox: BBox } | { all: true };
}

export interface CollectionQuery {
  excludedSourceIds?: readonly string[];
}

export interface CollectionOrchestratorOptions<TProvider, TItem, TQuery> {
  /** Domain and provider-map key the providers register under. */
  domain: ProviderDomain;
  /** Prefix of the outage log lines, e.g. `parking`. */
  logPrefix: string;
  /** The contract's operation name, as the outage log shows it. */
  name: string;
  /**
   * A provider's read. The query is the caller's with the disallowed sources
   * added, or only those when the caller passed none.
   */
  run(
    provider: TProvider,
    bbox: BBox,
    query: TQuery | CollectionQuery,
  ): Promise<{ items: TItem[]; partial?: DataSourcePartialReason }>;
  /** The sources an item was built from; one disallowed source drops it. */
  sourcesOf(item: TItem): readonly string[];
  /** Outage state shared with the caller's other operations; a fresh one by default. */
  outages?: ProviderOutages;
}

export interface CollectionOrchestrator<TProvider, TItem, TQuery> {
  /** Every provider registered across enabled integrations, in the operator's provider order. */
  providers(): TProvider[];
  /**
   * Fans the read out to every provider covering `bbox` in parallel,
   * tolerating individual failures, and concatenates their items in the
   * operator's provider order. There is no cross-provider dedup: each provider
   * dedups its own. The operator's disallowed sources are pushed into the
   * query and filtered again on each item's sources, so a provider that
   * ignores the hint still cannot leak them. `partial` is set when a provider
   * failed (`unavailable`) or reported a partial answer; `area` wins, since a
   * closer view then does load more.
   */
  read(bbox: BBox, query?: TQuery): Promise<{ items: TItem[]; partial?: DataSourcePartialReason }>;
}

export function coversBbox(coverage: CollectionProvider["coverage"], bbox: BBox): boolean {
  if (!coverage || "all" in coverage) return true;
  const [w, s, e, n] = bbox;
  const [cw, cs, ce, cn] = coverage.bbox;
  return !(e < cw || w > ce || n < cs || s > cn);
}

/** An item built from several records lists every member's source, so one disallowed member drops it. */
export function allowedSources(
  sources: readonly string[],
  disallowed: ReadonlySet<string>,
): boolean {
  return disallowed.size === 0 || !sources.some((id) => disallowed.has(id));
}

const EMPTY_EXCLUDED: ReadonlySet<string> = new Set();

/**
 * One whole-area read over every provider of a domain: coverage, the
 * operator's disallowed sources pushed and re-filtered, tolerated failures
 * logged once per outage, and the merged `partial` reason.
 */
export function createCollectionOrchestrator<
  TProvider extends CollectionProvider,
  TItem,
  TQuery extends CollectionQuery,
>(
  ctx: HostIntegrationContext,
  options: CollectionOrchestratorOptions<TProvider, TItem, TQuery>,
): CollectionOrchestrator<TProvider, TItem, TQuery> {
  const outages = options.outages ?? createProviderOutages(ctx.log, options.logPrefix);
  const providers = (): TProvider[] =>
    collectOrderedProviders<TProvider>(ctx, options.domain).map((entry) => entry.provider);

  return {
    providers,

    async read(bbox, query) {
      const covering = providers().filter((p) => coversBbox(p.coverage, bbox));
      if (covering.length === 0) return { items: [] };

      const disallowed = (await ctx.getDisallowedSourceIds?.()) ?? EMPTY_EXCLUDED;
      const queryExcluded = query?.excludedSourceIds;
      let excluded: ReadonlySet<string>;
      if ((!queryExcluded || queryExcluded.length === 0) && disallowed.size === 0) {
        excluded = EMPTY_EXCLUDED;
      } else {
        const merged = new Set<string>();
        if (queryExcluded) {
          for (const id of queryExcluded) merged.add(id);
        }
        for (const id of disallowed) merged.add(id);
        excluded = merged;
      }
      const providerQuery: TQuery | CollectionQuery =
        excluded.size > 0 ? { ...query, excludedSourceIds: [...excluded] } : (query ?? {});

      const settled = await Promise.allSettled(
        covering.map((p) => options.run(p, bbox, providerQuery)),
      );

      let hasArea = false;
      let hasUnavailable = false;
      let totalItems = 0;
      const batches: TItem[][] = [];
      for (let i = 0; i < settled.length; i++) {
        // One settled result per covering provider, in the same order.
        const provider = covering[i];
        const res = settled[i];
        if (!provider || !res) continue;
        if (res.status === "fulfilled") {
          outages.succeeded(provider.id);
          const batch = res.value.items;
          if (batch.length > 0) {
            batches.push(batch);
            totalItems += batch.length;
          }
          if (res.value.partial === "area") hasArea = true;
          else if (res.value.partial === "unavailable") hasUnavailable = true;
        } else {
          hasUnavailable = true;
          outages.failed(provider.id, options.name, res.reason);
        }
      }

      let kept: TItem[];
      if (totalItems === 0) {
        kept = [];
      } else if (excluded.size === 0) {
        const singleBatch = batches.length === 1 ? batches[0] : undefined;
        if (singleBatch) {
          // Return a detached copy so callers cannot mutate a provider's internal array.
          kept = singleBatch.slice();
        } else {
          kept = new Array<TItem>(totalItems);
          let offset = 0;
          for (const batch of batches) {
            for (const item of batch) {
              kept[offset++] = item;
            }
          }
        }
      } else {
        kept = [];
        for (const batch of batches) {
          for (const item of batch) {
            if (allowedSources(options.sourcesOf(item), excluded)) {
              kept.push(item);
            }
          }
        }
      }

      const partial: DataSourcePartialReason | null = hasArea
        ? "area"
        : hasUnavailable
          ? "unavailable"
          : null;
      return partial ? { items: kept, partial } : { items: kept };
    },
  };
}
