import { Cron } from "croner";
import type postgres from "postgres";
import { pickOptInCronExpression } from "../../utils/cron-expression.js";
import { ScheduledJobDeferred } from "../execution/admission.js";
import type { SearchIndexOperationLock } from "../search-index/operation-lock.js";
import { DEFAULT_NOTABLE_MIN_SITELINKS } from "./sparql.js";
import { hasCurrentNotablePlaces, type NotablePlacesRuntimeState } from "./state.js";

export interface NotablePlacesSettings {
  endpoint?: string;
  minSitelinks: number;
}

/** `NOTABLE_PLACES_SPARQL_URL` and `NOTABLE_PLACES_MIN_SITELINKS`, defaults when unset. */
export function notablePlacesSettings(env: NodeJS.ProcessEnv = process.env): NotablePlacesSettings {
  const endpoint = env.NOTABLE_PLACES_SPARQL_URL?.trim() || undefined;
  const parsed = Number.parseInt(env.NOTABLE_PLACES_MIN_SITELINKS ?? "", 10);
  const minSitelinks =
    Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_NOTABLE_MIN_SITELINKS;
  return { endpoint, minSitelinks };
}

export interface NotablePlacesLogger {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
}

export interface NotablePlacesScheduleOptions {
  sql: postgres.Sql;
  runtimeState: NotablePlacesRuntimeState;
  operationLock: SearchIndexOperationLock;
  logger: NotablePlacesLogger;
  /** Overrides `NOTABLE_PLACES_REFRESH_CRON`; "off" disables refreshes and the first build. */
  cronExpression?: string;
  runOwned: (trigger: "cron" | "bootstrap") => Promise<void>;
}

export interface NotablePlacesSchedule {
  /**
   * Builds the index now if none is published yet or an older builder wrote
   * it; resolves when that build ends.
   */
  buildIfMissingOrOutdated(): Promise<void>;
  stop(): void;
}

/**
 * When explicitly scheduled, keeps the notable-places index fresh with one
 * build when the data-manager starts without a snapshot of the current
 * builder version, then a refresh on the schedule. A failed build leaves the
 * previous snapshot in place and is retried at the next run.
 */
export function scheduleNotablePlaces(opts: NotablePlacesScheduleOptions): NotablePlacesSchedule {
  const expression = pickOptInCronExpression(opts.cronExpression, "NOTABLE_PLACES_REFRESH_CRON");
  const run = async (trigger: "cron" | "bootstrap"): Promise<void> => {
    if (opts.operationLock.inFlight) return;
    if (trigger === "bootstrap")
      opts.logger.info(
        { reason: "no current snapshot published" },
        "notable-places: build starting",
      );
    try {
      if (!opts.runOwned) throw Error("Durable notable-places admission is unavailable");
      await opts.runOwned(trigger);
    } catch (error) {
      if (error instanceof ScheduledJobDeferred) return opts.logger.info({}, error.message);
      opts.logger.warn({ err: (error as Error).message }, "notable-places: build failed");
    }
  };
  const cron = expression
    ? new Cron(expression, { name: "notable-places-refresh", protect: true }, () => run("cron"))
    : null;
  return {
    async buildIfMissingOrOutdated() {
      if (!expression) return;
      if (await hasCurrentNotablePlaces(opts.sql)) return;
      await run("bootstrap");
    },
    stop() {
      cron?.stop();
    },
  };
}
