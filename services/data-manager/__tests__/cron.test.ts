import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduledJobs } from "croner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The cron handlers reach the module-level drizzle `db` directly (e.g.
// `finalizeJobRow` in `runSync`/`runAutoBump`'s finally block). Against the
// real `postgres-js` pool there is no server in the unit env, so the query
// never resolves and the test hangs to the 15s timeout. Mock the db module to
// a chainable thenable that resolves immediately: no query ever executes.

vi.mock("../src/db/index.js", () => {
  const makeChain = (result: unknown[] = []) => {
    const chain: Record<string, unknown> = {
      select: () => chain,
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => Promise.resolve(result),
      returning: () => Promise.resolve(result),
      insert: () => chain,
      values: () => chain,
      update: () => chain,
      set: () => chain,
      // Make the chain awaitable so a terminal `.where(...)`/`.values(...)`
      // resolves like a real drizzle query.
      // biome-ignore lint/suspicious/noThenProperty: mocks Drizzle's thenable query builder
      then: (onFulfilled: (v: unknown[]) => unknown, onRejected?: (e: unknown) => unknown) =>
        Promise.resolve(result).then(onFulfilled, onRejected),
    };
    return chain;
  };
  return {
    db: makeChain(),
    sql: {
      end: async () => {},
      begin: vi.fn(async (run: (tx: unknown) => Promise<void>) => run({})),
      unsafe: vi.fn(),
    },
  };
});

import type {
  DataExecutionInput,
  DataExecutionStatus,
} from "@openmapx/core/data-manager-contracts";
import { OSM_SEARCH_SCHEMA_VERSION } from "@openmapx/core/published-data";
import {
  awaitInflightSync,
  type CronHandles,
  type CronSetupOptions,
  setupCron as setupProductionCron,
} from "../src/cron.js";
import { sql } from "../src/db/index.js";
import { ScheduledJobDeferred } from "../src/jobs/execution/admission.js";
import type { DataExecutionReceiver } from "../src/jobs/execution/api.js";
import { startLocalDataExecution } from "../src/jobs/execution/local.js";
import { DataConfigurationMaintenanceBusy } from "../src/jobs/execution/store.js";
import * as trafficEvidence from "../src/jobs/traffic/evidence.js";
import * as spanEdges from "../src/jobs/traffic/span-edges.js";
import { resolveOperationsProfile } from "../src/jobs/transitous/operations-profile.js";
import {
  createSingleFlightController,
  type SingleFlightController,
} from "../src/jobs/transitous/single-flight.js";

// Vitest's fake timers leave node:timers/promises alone, so the wait for another
// job goes through the global timer here.
vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:timers/promises")>()),
  setTimeout: (ms: number, value: unknown, options?: { signal?: AbortSignal }) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms, value);
      const abort = () => {
        clearTimeout(timer);
        reject(options?.signal?.reason);
      };
      if (options?.signal?.aborted) abort();
      else options?.signal?.addEventListener("abort", abort, { once: true });
    }),
}));
vi.mock("../src/jobs/execution/local.js", () => ({
  runLocalDataExecution: async (_input: unknown, run: () => Promise<unknown>) => run(),
  startLocalDataExecution: vi.fn(async (_input: unknown, run: () => Promise<unknown>) => ({
    status: {},
    completion: run(),
  })),
}));
function receipt(patch: Partial<DataExecutionStatus> = {}): DataExecutionStatus {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    operationKey: "opk1_unit_cron_original",
    fingerprint: "a".repeat(64),
    admittedAt: 1,
    deadlineAt: 4102444800000,
    kind: "transit-sync",
    status: "succeeded",
    publication: "committed",
    cancellationRequestedAt: null,
    progress: 1,
    diagnostics: { tail: [], truncated: false },
    ...patch,
  };
}
function receiverFixture(patch: Partial<DataExecutionReceiver> = {}): DataExecutionReceiver {
  const unsupported = async (): Promise<never> => {
    throw Error("Unused fixture receiver operation");
  };
  return {
    admitLocal: async () => receipt(),
    runLocal: unsupported,
    admitMaintenance: async () => receipt({ kind: "transit-maintenance" }),
    subscribe: () => () => {},
    legacyResult: () => undefined,
    admit: unsupported,
    link: unsupported,
    inspect: async () => receipt(),
    lookup: unsupported,
    requestCancel: unsupported,
    inspectFence: unsupported,
    settleFence: unsupported,
    ...patch,
  };
}
function setupCron(options: CronSetupOptions) {
  return setupProductionCron({ executionReceiver: receiverFixture(), ...options });
}

describe("setupCron", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "openmapx-cron-"));
  });

  afterEach(() => {
    // Croner keeps a *global* named-job registry. A test that throws or times
    // out before its own `handles.stop()` runs would otherwise leak its named
    // jobs, and the next `setupCron` fails with "name already taken". Stop
    // everything still registered regardless of how the test ended. Iterate a
    // copy: `.stop()` mutates `scheduledJobs`.
    for (const job of [...scheduledJobs]) job.stop();
    rmSync(dataDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const makeController = (): SingleFlightController => createSingleFlightController();

  describe("protected schedule lifetimes", () => {
    const everySecond = "* * * * * *";
    type Schedule = Pick<
      CronHandles,
      | "syncCron"
      | "feedProxyReloadCron"
      | "stalenessCheckCron"
      | "autoBumpCron"
      | "trafficExtractCron"
      | "trafficLiveCron"
      | "trafficPredictedCron"
    >;
    const schedules: {
      key: keyof Schedule;
      configure: (work: () => Promise<void>) => Partial<CronSetupOptions>;
    }[] = [
      {
        key: "syncCron",
        configure: (work) => ({
          syncCronExpression: everySecond,
          executionReceiver: receiverFixture(),
          // Keep the post-sync check pending after the domain lock releases:
          // the scheduler must still own the complete callback lifetime.
          runStalenessCheck: work,
        }),
      },
      {
        key: "feedProxyReloadCron",
        configure: (work) => ({
          feedProxyReloadCronExpression: everySecond,
          executionReceiver: receiverFixture({
            admitMaintenance: async () => {
              await work();
              return receipt({ kind: "transit-maintenance" });
            },
          }),
        }),
      },
      {
        key: "stalenessCheckCron",
        configure: (work) => ({
          stalenessCheckCronExpression: everySecond,
          runStalenessCheck: work,
        }),
      },
      {
        key: "autoBumpCron",
        configure: (work) => ({
          autoBumpCronExpression: everySecond,
          catalogReview: {
            resolveCatalogProposal: async () => {
              await work();
              return { proposalId: "00000000-0000-4000-8000-000000000001" };
            },
          } as unknown as CronSetupOptions["catalogReview"],
        }),
      },
      {
        key: "trafficExtractCron",
        configure: (work) => ({
          trafficExtractCronExpression: everySecond,
          isTrafficExtractStale: async () => {
            await work();
            return false;
          },
        }),
      },
      {
        key: "trafficLiveCron",
        configure: (work) => ({
          trafficLiveCronExpression: everySecond,
          fetchLiveTrafficCsv: async () => {
            await work();
            return "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n";
          },
        }),
      },
      {
        key: "trafficPredictedCron",
        configure: (work) => ({
          trafficPredictedCronExpression: everySecond,
          bakePredicted: async () => {
            await work();
            return {
              segments: 0,
              malformed: 0,
              rows: 0,
              tiles: 0,
              built: false,
              resolvable: 0,
              matched: 0,
              matchRatePct: 0,
              coverageRatePct: 0,
              wayCount: 0,
              edgeCount: 0,
            };
          },
        }),
      },
    ];

    describe.each(schedules)("$key", ({ key, configure }) => {
      it.each(["resolve", "reject"] as const)(
        "blocks scheduled overlap until work and cleanup %s, then admits the next tick",
        async (outcome) => {
          vi.useFakeTimers();
          try {
            vi.setSystemTime(new Date("2026-10-21T00:00:00Z"));
            let resolve!: () => void;
            let reject!: (error: Error) => void;
            const pending = new Promise<void>((fulfill, fail) => {
              resolve = fulfill;
              reject = fail;
            });
            const pendingOperations = new Set<Promise<unknown>>();
            function trackCalls<Args extends unknown[], Result>(
              operation: (...args: Args) => Promise<Result>,
            ) {
              return (...args: Args): Promise<Result> => {
                const result = operation(...args);
                pendingOperations.add(result);
                void result.then(
                  () => pendingOperations.delete(result),
                  () => pendingOperations.delete(result),
                );
                return result;
              };
            }
            if (key === "trafficLiveCron") {
              // Track actual I/O, including failure evidence, independently of
              // Croner's busy flag. A missing callback return must still clean up.
              const evidence = { ...trafficEvidence };
              const spans = { ...spanEdges };
              vi.spyOn(trafficEvidence, "recordTrafficFlowSuccess").mockImplementation(
                trackCalls(evidence.recordTrafficFlowSuccess),
              );
              vi.spyOn(trafficEvidence, "recordTrafficFlowFailure").mockImplementation(
                trackCalls(evidence.recordTrafficFlowFailure),
              );
              vi.spyOn(trafficEvidence, "recordTrafficConditionsSuccess").mockImplementation(
                trackCalls(evidence.recordTrafficConditionsSuccess),
              );
              vi.spyOn(trafficEvidence, "recordTrafficConditionsFailure").mockImplementation(
                trackCalls(evidence.recordTrafficConditionsFailure),
              );
              vi.spyOn(trafficEvidence, "recordTrafficGraphSuccess").mockImplementation(
                trackCalls(evidence.recordTrafficGraphSuccess),
              );
              vi.spyOn(trafficEvidence, "recordTrafficGraphFailure").mockImplementation(
                trackCalls(evidence.recordTrafficGraphFailure),
              );
              vi.spyOn(spanEdges, "loadSpanEdgeCache").mockImplementation(
                trackCalls(spans.loadSpanEdgeCache),
              );
              vi.spyOn(spanEdges, "saveSpanEdgeCache").mockImplementation(
                trackCalls(spans.saveSpanEdgeCache),
              );
            }
            const work = vi
              .fn()
              .mockImplementationOnce(trackCalls(() => pending))
              .mockResolvedValue(undefined);
            const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
            const confDir = join(dataDir, "motis-feed-proxy", "conf");
            mkdirSync(confDir, { recursive: true });
            const confPath = join(confDir, "default.conf");
            writeFileSync(confPath, "server { listen 80; }\n");
            utimesSync(confPath, new Date(Date.now()), new Date(Date.now()));
            let handles: CronHandles | undefined;
            try {
              handles = setupCron({
                dataDir,
                countries: ["de"],
                store: {} as never,
                singleFlight: makeController(),
                logger,
                githubIssueSink: null,
                syncCronExpression: "disabled",
                feedProxyReloadCronExpression: "disabled",
                stalenessCheckCronExpression: "disabled",
                autoBumpCronExpression: "disabled",
                overtureEnabled: false,
                overtureConflationRetryCronExpression: "disabled",
                trafficExtractCronExpression: "disabled",
                trafficLiveCronExpression: "disabled",
                trafficPredictedCronExpression: "disabled",
                roadConditionsFeedUrl: "https://traffic.example.test",
                roadConditionsFeedToken: "",
                runStalenessCheck: async () => {},
                fetchConditionsJson: async () =>
                  '{"schema_version":2,"complete":true,"conditions":[]}',
                fetchTrafficPolicy: async () => ({
                  revision: "synthetic",
                  validUntil: new Date(Date.now() + 120_000).toISOString(),
                  disallowedSourceIds: [],
                }),
                readTrafficGraphState: async () => ({
                  generation: "synthetic",
                  engineBootId: "test",
                }),
                loadWaysToEdges: async () => new Map(),
                writeLiveTraffic: async () => ({
                  written: 0,
                  matched: 0,
                  total: 0,
                  outOfBounds: 0,
                  closedEdges: 0,
                  cappedEdges: 0,
                  overridesUnresolved: 0,
                  appliedObservationIds: [],
                }),
                ...configure(work),
              });
              const job = handles[key];
              expect(job).not.toBeNull();
              if (!job) throw new Error("Expected enabled schedule");
              // Fire the actual registered timer, not runXNow/trigger(), which
              // bypass the scheduler's overrun decision.
              await vi.advanceTimersByTimeAsync(1000);
              expect(work).toHaveBeenCalledTimes(1);
              expect(job.isBusy()).toBe(true);
              await vi.advanceTimersByTimeAsync(2000);
              expect(work).toHaveBeenCalledTimes(1);
              expect(job.isBusy()).toBe(true);

              if (outcome === "reject") reject(new Error("Synthetic scheduled failure"));
              else resolve();
              await vi.waitFor(() => expect(job.isBusy()).toBe(false), { interval: 1 });
              if (outcome === "reject") {
                expect(
                  logger.error.mock.calls.length + logger.warn.mock.calls.length,
                ).toBeGreaterThan(0);
              }
              // A successful heartbeat only reloads a newly changed file.
              utimesSync(confPath, new Date(Date.now()), new Date(Date.now()));
              await vi.advanceTimersByTimeAsync(1000);
              expect(work).toHaveBeenCalledTimes(2);
              await vi.waitFor(() => expect(job.isBusy()).toBe(false), { interval: 1 });
              handles.stop();
              await vi.advanceTimersByTimeAsync(2000);
              expect(work).toHaveBeenCalledTimes(2);
            } finally {
              handles?.stop();
              resolve();
              // Each settled I/O operation may enqueue the next awaited tail.
              // Drain microtasks between batches; timers are already stopped.
              do {
                await Promise.allSettled([...pendingOperations]);
                await vi.advanceTimersByTimeAsync(0);
              } while (pendingOperations.size > 0);
              if (handles) await handles.trafficLive.closeWriter();
              if (key === "trafficLiveCron") {
                expect(
                  logger.info.mock.calls.filter(
                    ([message]) => message === "traffic-live: cycle complete",
                  ),
                ).toHaveLength(work.mock.calls.length);
              }
            }
          } finally {
            vi.useRealTimers();
          }
        },
      );
    });
  });

  describe("a scheduled job that meets another data job", () => {
    const minute = 60_000;
    const busy = async (): Promise<never> => {
      throw new DataConfigurationMaintenanceBusy();
    };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const start = (extra: Partial<CronSetupOptions>) =>
      setupCron({
        dataDir,
        countries: ["de"],
        store: {} as never,
        singleFlight: makeController(),
        logger,
        githubIssueSink: null,
        syncCronExpression: "disabled",
        feedProxyReloadCronExpression: "disabled",
        stalenessCheckCronExpression: "disabled",
        autoBumpCronExpression: "disabled",
        overtureEnabled: false,
        trafficExtractCronExpression: "disabled",
        trafficLiveCronExpression: "disabled",
        trafficPredictedCronExpression: "disabled",
        roadConditionsFeedUrl: "https://traffic.example.test",
        roadConditionsFeedToken: "",
        isTrafficExtractStale: async () => false,
        runStalenessCheck: async () => {},
        ...extra,
      });

    beforeEach(() => {
      vi.clearAllMocks();
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("waits until that job has finished and then runs once", async () => {
      const admitLocal = vi
        .fn(async () => receipt())
        .mockImplementationOnce(busy)
        .mockImplementationOnce(busy);
      const handles = start({ executionReceiver: receiverFixture({ admitLocal }) });

      const run = handles.runSyncNow();
      await vi.advanceTimersByTimeAsync(5 * minute);
      await run;

      expect(admitLocal).toHaveBeenCalledTimes(3);
      expect(logger.error).not.toHaveBeenCalled();
      expect(
        logger.info.mock.calls.filter(([message]) => message.includes("waiting for")),
      ).toHaveLength(1);
      handles.stop();
    });

    it("waits while that job publishes its result", async () => {
      // The configuration fence answers with an error class of its own.
      const admitLocal = vi
        .fn(async () => receipt())
        .mockImplementationOnce(async () => {
          throw Object.assign(Error("configuration_maintenance_busy"), { statusCode: 409 });
        });
      const handles = start({ executionReceiver: receiverFixture({ admitLocal }) });

      const run = handles.runSyncNow();
      await vi.advanceTimersByTimeAsync(minute);
      await run;

      expect(admitLocal).toHaveBeenCalledTimes(2);
      handles.stop();
    });

    it("applies to maintenance and in-process jobs too", async () => {
      const confDir = join(dataDir, "motis-feed-proxy", "conf");
      mkdirSync(confDir, { recursive: true });
      writeFileSync(join(confDir, "default.conf"), "server { listen 80; }\n");
      const admitMaintenance = vi
        .fn(async () => receipt({ kind: "transit-maintenance" }))
        .mockImplementationOnce(busy);
      const bakePredicted = vi.fn(async () => ({}) as never);
      const isTrafficExtractStale = vi.fn(async () => false);
      const resolveCatalogProposal = vi
        .fn(async () => ({ proposalId: "00000000-0000-4000-8000-000000000001" }))
        .mockImplementationOnce(busy);
      vi.mocked(startLocalDataExecution).mockImplementationOnce(busy).mockImplementationOnce(busy);
      const handles = start({
        executionReceiver: receiverFixture({ admitMaintenance }),
        catalogReview: { resolveCatalogProposal } as unknown as CronSetupOptions["catalogReview"],
        bakePredicted,
        isTrafficExtractStale,
      });

      const runs = Promise.all([
        handles.runFeedProxyReloadNow(),
        handles.runAutoBumpNow(),
        handles.runTrafficPredictedNow(),
        handles.runTrafficExtractGuardNow(),
      ]);
      await vi.advanceTimersByTimeAsync(minute);
      await runs;

      expect(admitMaintenance).toHaveBeenCalledTimes(2);
      expect(resolveCatalogProposal).toHaveBeenCalledTimes(2);
      expect(bakePredicted).toHaveBeenCalledOnce();
      expect(isTrafficExtractStale).toHaveBeenCalledOnce();
      handles.stop();
    });

    it("lets the jobs Data Manager starts elsewhere wait in the same way", async () => {
      const admit = vi.fn(async () => "admitted").mockImplementationOnce(busy);
      const handles = start({});

      const run = handles.admitInTurn("search-index-build", admit);
      await vi.advanceTimersByTimeAsync(minute);

      await expect(run).resolves.toBe("admitted");
      expect(admit).toHaveBeenCalledTimes(2);
      handles.stop();
    });

    it("does not repeat work that failed after its admission", async () => {
      const bakePredicted = vi.fn(async () => {
        throw Error("bake failed");
      });
      const handles = start({ bakePredicted });

      await handles.runTrafficPredictedNow();
      await vi.advanceTimersByTimeAsync(5 * minute);

      expect(bakePredicted).toHaveBeenCalledOnce();
      expect(logger.error).toHaveBeenCalledWith("traffic-predicted: cycle failed", {
        err: "bake failed",
      });
      handles.stop();
    });

    it("gives up after an hour and reports the lost run", async () => {
      const admitLocal = vi.fn(busy);
      const handles = start({ executionReceiver: receiverFixture({ admitLocal }) });

      const run = handles.runSyncNow();
      await vi.advanceTimersByTimeAsync(59 * minute);
      expect(logger.error).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2 * minute);
      await run;

      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        "transitous-cron: sync remains failed or pending",
        { err: expect.stringContaining("still running after 60 minutes") },
      );
      const attempts = admitLocal.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60 * minute);
      expect(admitLocal).toHaveBeenCalledTimes(attempts);
      handles.stop();
    });

    it("keeps one run waiting per job", async () => {
      let free = false;
      const admitLocal = vi.fn(async () => (free ? receipt() : busy()));
      const handles = start({
        syncCronExpression: "* * * * *",
        executionReceiver: receiverFixture({ admitLocal }),
      });

      // Later ticks of the schedule, and a run from elsewhere, find one waiting.
      await vi.advanceTimersByTimeAsync(10 * minute);
      await handles.runSyncNow();
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("an earlier run is pending"),
      );
      handles.syncCron?.pause();
      admitLocal.mockClear();
      free = true;
      // Nor does a run overtake the one that sleeps until its next attempt.
      await handles.runSyncNow();
      expect(admitLocal).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10 * minute);

      expect(admitLocal).toHaveBeenCalledOnce();
      expect(logger.error).not.toHaveBeenCalled();
      handles.stop();
    });

    it("ends the wait when Data Manager stops", async () => {
      const admitLocal = vi.fn(busy);
      const handles = start({ executionReceiver: receiverFixture({ admitLocal }) });

      const run = handles.runSyncNow();
      await vi.advanceTimersByTimeAsync(minute);
      const attempts = admitLocal.mock.calls.length;
      handles.stop();
      await run;
      await vi.advanceTimersByTimeAsync(5 * minute);

      expect(admitLocal).toHaveBeenCalledTimes(attempts);
      expect(logger.error).not.toHaveBeenCalled();
    });
  });

  describe("OSM refresh", () => {
    const region = "europe/germany/berlin";
    const revisionId = `cfg1_${"a".repeat(43)}`;
    const sourceIdentity = "b".repeat(64);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const extract = { type: "osm-pbf", id: region, region, sha256: "new" };

    const apply = (applied: string, streetConsumer = true) => {
      const dir = join(dataDir, "state/data-manager/applied");
      mkdirSync(dir, { recursive: true });
      const facts = { version: 1, enabled: [], countries: [], region: applied, basemap: "build" };
      writeFileSync(
        join(dir, "plan.json"),
        JSON.stringify({
          revisionId,
          region: applied,
          plan: [],
          facts: { ...facts, streetConsumer },
        }),
      );
    };
    const publishIndex = (index: { region: string; fingerprint: string } | null) =>
      vi.mocked(sql.unsafe).mockImplementation((async (query: string) =>
        query.includes("to_regclass")
          ? [{ exists: index !== null }]
          : [
              {
                region: index?.region,
                source_fingerprint: index?.fingerprint,
                schema_version: OSM_SEARCH_SCHEMA_VERSION,
                started_at: null,
                published_at: null,
                updated_at: null,
              },
            ]) as never);
    /** Every job succeeds unless `outcomes` says otherwise for its kind. */
    const start = (
      outcomes: Partial<Record<DataExecutionInput["kind"], () => DataExecutionStatus>> = {},
    ) => {
      const admitLocal = vi.fn(
        async (input: DataExecutionInput, _source: unknown) =>
          outcomes[input.kind]?.() ??
          receipt({
            kind: input.kind,
            ...(input.kind === "download-osm" && {
              result: { kind: input.kind, region, sizeBytes: 1, sourceIdentity },
            }),
          }),
      );
      const handles = setupCron({
        dataDir,
        configurationInfraDir: dataDir,
        countries: [],
        store: { getAll: () => [extract] } as never,
        singleFlight: makeController(),
        logger,
        githubIssueSink: null,
        trafficExtractCronExpression: "disabled",
        roadConditionsFeedUrl: "",
        executionReceiver: receiverFixture({ admitLocal }),
      });
      const admitted = () => admitLocal.mock.calls.map(([input]) => input.kind);
      return { handles, admitLocal, admitted };
    };
    const busy = (): never => {
      throw new DataConfigurationMaintenanceBusy();
    };

    beforeEach(() => {
      vi.clearAllMocks();
      vi.stubEnv("OPENMAPX_REGION", region);
      apply(region);
      publishIndex({ region, fingerprint: "sha256:old" });
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    it("runs only with both a schedule and a region", () => {
      for (const [expression, configured, scheduled] of [
        [undefined, region, false],
        ["", region, false],
        ["off", region, false],
        ["0 8 * * 0", "", false],
        ["0 8 * * 0", region, true],
      ] as const) {
        vi.stubEnv("OSM_REFRESH_CRON", expression);
        vi.stubEnv("OPENMAPX_REGION", configured);
        const { handles } = start();
        expect(handles.osmRefreshCron !== null, `${expression} ${configured}`).toBe(scheduled);
        handles.stop();
      }
    });

    it("downloads the extract, links it and rebuilds an index made from another one", async () => {
      const { handles, admitLocal } = start();
      await handles.runOsmRefreshNow();
      expect(admitLocal.mock.calls).toEqual([
        [{ kind: "download-osm", region }, { trigger: "cron" }],
        [
          {
            kind: "link-current",
            revisionId,
            sources: ["osm"],
            expectedSources: { osm: sourceIdentity },
          },
          { trigger: "cron" },
        ],
        [{ kind: "search-index-build", region }, { trigger: "cron" }],
      ]);
    });

    it.each([
      ["is current", { region, fingerprint: "sha256:new" }],
      ["covers another region", { region: "europe/monaco", fingerprint: "sha256:old" }],
      ["does not exist", null],
    ])("builds no index when it %s", async (_case, index) => {
      publishIndex(index);
      const { handles, admitted } = start();
      await handles.runOsmRefreshNow();
      expect(admitted()).toEqual(["download-osm", "link-current"]);
    });

    it("links nothing without a consumer of the extract", async () => {
      apply(region, false);
      const { handles, admitted } = start();
      await handles.runOsmRefreshNow();
      expect(admitted()).toEqual(["download-osm", "search-index-build"]);
    });

    it("leaves a region alone that the host has applied since Data Manager started", async () => {
      const { handles, admitted } = start({
        "download-osm": () => {
          apply("europe/monaco");
          return receipt({ kind: "download-osm" });
        },
      });
      for (const _run of ["during", "after"])
        await expect(handles.runOsmRefreshNow()).rejects.toThrow("the region has changed");
      expect(admitted()).toEqual(["download-osm"]);
    });

    it("ends with a download that failed or never had its turn", async () => {
      const failed = start({
        "download-osm": () => receipt({ kind: "download-osm", status: "failed" }),
      });
      await expect(failed.handles.runOsmRefreshNow()).rejects.toThrow("failed");
      expect(failed.admitted()).toEqual(["download-osm"]);
      failed.handles.stop();

      vi.useFakeTimers();
      const waiting = start({ "download-osm": busy });
      const run = expect(waiting.handles.runOsmRefreshNow()).rejects.toThrow("after 60 minutes");
      await vi.advanceTimersByTimeAsync(61 * 60_000);
      await run;
      expect(new Set(waiting.admitted())).toEqual(new Set(["download-osm"]));
    });

    it.each([
      ["failed", () => receipt({ kind: "link-current", status: "failed" })],
      [
        "was deferred",
        () => {
          throw new ScheduledJobDeferred("link-current");
        },
      ],
    ])("still rebuilds the index when linking %s", async (_case, outcome) => {
      const { handles, admitted } = start({ "link-current": outcome });
      await handles.runOsmRefreshNow();
      expect(admitted()).toEqual(["download-osm", "link-current", "search-index-build"]);
    });

    it("starts no further job once Data Manager stops", async () => {
      vi.useFakeTimers();
      const { handles, admitted } = start({ "link-current": busy });
      const run = expect(handles.runOsmRefreshNow()).rejects.toThrow("Data Manager is stopping");
      await vi.advanceTimersByTimeAsync(60_000);
      handles.stop();
      await run;
      expect(admitted()).not.toContain("search-index-build");
    });

    it("starts no index build when Data Manager stops while it reads the index", async () => {
      const { handles, admitted } = start();
      vi.mocked(sql.unsafe).mockImplementationOnce((async () => {
        handles.stop();
        return [{ exists: true }];
      }) as never);
      await expect(handles.runOsmRefreshNow()).rejects.toThrow("Data Manager is stopping");
      expect(admitted()).toEqual(["download-osm", "link-current"]);
    });
  });

  it("refuses scheduled world updates when maintenance blocks mutations", async () => {
    vi.stubEnv("TILESERVER_BASEMAP", "openfreemap");
    mkdirSync(join(dataDir, "openfreemap/live"), { recursive: true });
    const error = vi.fn();
    const { sql } = await import("../src/db/index.js");
    const handles = setupCron({
      dataDir,
      countries: [],
      store: {} as never,
      singleFlight: makeController(),
      logger: { info: vi.fn(), warn: vi.fn(), error },
    });
    try {
      await scheduledJobs.find((job) => job.name === "openfreemap-world")?.trigger();
      expect(sql.begin).toHaveBeenCalled();
      expect(error).toHaveBeenCalled();
    } finally {
      handles.stop();
      vi.unstubAllEnvs();
    }
  });
  it("schedules monthly world replacement only in world mode and honors overrides", () => {
    try {
      for (const [mode, cron, expected] of [
        ["build", "", null],
        ["openfreemap", "", "0 3 1 * *"],
        ["openfreemap", "off", null],
        ["openfreemap", "0 2 * * 2", "0 2 * * 2"],
      ] as const) {
        vi.stubEnv("TILESERVER_BASEMAP", mode);
        vi.stubEnv("OPENFREEMAP_REFRESH_CRON", cron);
        const handles = setupCron({
          dataDir,
          countries: [],
          store: {} as never,
          singleFlight: makeController(),
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        });
        expect(
          scheduledJobs.find((job) => job.name === "openfreemap-world")?.getPattern() ?? null,
        ).toBe(expected);
        handles.stop();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("leaves all three regional jobs unscheduled without a transit selection", () => {
    const info = vi.fn();
    const handles = setupCron({
      dataDir,
      countries: [],
      operationsPolicy: resolveOperationsProfile({ allowEmptyRegional: true }),
      store: {} as never,
      singleFlight: makeController(),
      logger: { info, warn: vi.fn(), error: vi.fn() },
      syncCronExpression: "* * * * *",
    });
    expect(handles.syncCron).toBeNull();
    expect(handles.stalenessCheckCron).toBeNull();
    expect(handles.feedProxyReloadCron).toBeNull();
    for (const name of ["sync", "staleness-check", "feed-proxy-reload"])
      expect(info).toHaveBeenCalledWith(`transitous-${name} disabled: no transit selection`);
    handles.stop();
  });

  it("respects TRANSITOUS_SYNC_CRON=disabled by returning a null syncCron", () => {
    const handles = setupCron({
      dataDir,
      countries: ["de"],
      store: {} as never,
      singleFlight: makeController(),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      syncCronExpression: "disabled",
      feedProxyReloadCronExpression: "disabled",
    });
    expect(handles.syncCron).toBeNull();
    expect(handles.feedProxyReloadCron).toBeNull();
    handles.stop();
  });

  it.each([
    { countries: ["de"] },
    { feedAllowList: ["de_local"] },
    { profile: "planet", confirmPlanet: true },
  ])("keeps the default schedules for %j when Compose passes empty cron strings", (selection) => {
    const operationsPolicy = resolveOperationsProfile(selection);
    const handles = setupCron({
      dataDir,
      countries: operationsPolicy.countries,
      operationsPolicy,
      store: {} as never,
      singleFlight: makeController(),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      syncCronExpression: "",
      feedProxyReloadCronExpression: "",
      stalenessCheckCronExpression: "",
    });
    // Unset-via-compose must fall through to the built-in schedule, not turn it off.
    expect(handles.syncCron).not.toBeNull();
    expect(handles.stalenessCheckCron).not.toBeNull();
    expect(handles.feedProxyReloadCron).not.toBeNull();
    handles.stop();
  });

  it("opens a pipeline-failure issue when a scheduled sync ends in error", async () => {
    const createIssue = vi.fn(async (_title: string, _body: string) => "https://x/issues/1");
    const runPipeline = vi.fn().mockResolvedValue({
      jobId: "job-x",
      results: [
        { stage: "motis-health", status: "failed" as const, error: { message: "rentals empty" } },
      ],
      finalStatus: "failed" as const,
    });
    const handles = setupCron({
      dataDir,
      countries: ["de"],
      store: {} as never,
      singleFlight: makeController(),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      syncCronExpression: "0 0 1 1 *",
      feedProxyReloadCronExpression: "disabled",
      stalenessCheckCronExpression: "disabled",
      executionReceiver: receiverFixture({
        admitLocal: async () => {
          await runPipeline();
          return receipt({ status: "failed" });
        },
        legacyResult: () => ({
          results: [
            { stage: "motis-health", status: "failed", error: { message: "rentals empty" } },
          ],
        }),
      }),
      runStalenessCheck: async () => {},
      githubIssueSink: { findOpenIssueByTitle: async () => null, createIssue },
    });

    await handles.runSyncNow();
    expect(runPipeline).toHaveBeenCalledTimes(1);
    expect(createIssue).toHaveBeenCalledTimes(1);
    const [title, body] = createIssue.mock.calls[0] ?? [];
    expect(title).toContain("cron");
    expect(body).toContain("motis-health");
    handles.stop();
  });

  it("keeps observing running unknown publication and alerts on the original partial terminal", async () => {
    const inspect = vi
        .fn()
        .mockResolvedValueOnce(receipt({ status: "running", publication: "unknown" }))
        .mockResolvedValueOnce(receipt({ status: "partially_succeeded" })),
      cancel = vi.fn(),
      createIssue = vi.fn(async () => "https://x/issues/2"),
      staleness = vi.fn(async () => {});
    const handles = setupCron({
      dataDir,
      countries: ["de"],
      store: {} as never,
      singleFlight: makeController(),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      syncCronExpression: "disabled",
      feedProxyReloadCronExpression: "disabled",
      stalenessCheckCronExpression: "disabled",
      runStalenessCheck: staleness,
      githubIssueSink: { createIssue },
      executionReceiver: receiverFixture({
        admitLocal: async () => receipt({ status: "running", publication: "unknown" }),
        inspect,
        requestCancel: cancel,
      }),
    });
    try {
      await handles.runSyncNow();
      expect(inspect).toHaveBeenCalledTimes(2);
      expect(createIssue).toHaveBeenCalledOnce();
      expect(staleness).toHaveBeenCalledOnce();
      expect(cancel).not.toHaveBeenCalled();
    } finally {
      handles.stop();
    }
  });

  describe("auto-bump cron", () => {
    it("is opt-in: an unset schedule leaves the cron disabled", () => {
      const handles = setupCron({
        dataDir,
        countries: [],
        store: {} as never,
        singleFlight: makeController(),
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        syncCronExpression: "disabled",
        feedProxyReloadCronExpression: "disabled",
        stalenessCheckCronExpression: "disabled",
      });
      expect(handles.autoBumpCron).toBeNull();
      handles.stop();
    });

    it("delegates proposal creation to the installed paired resolver without invoking host operations", async () => {
      const resolveCatalogProposal = vi.fn(async () => ({
        proposalId: "00000000-0000-4000-8000-000000000001",
      })) as unknown as NonNullable<CronSetupOptions["catalogReview"]>["resolveCatalogProposal"];
      const handles = setupCron({
        dataDir,
        countries: [],
        store: {} as never,
        singleFlight: makeController(),
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        syncCronExpression: "disabled",
        feedProxyReloadCronExpression: "disabled",
        stalenessCheckCronExpression: "disabled",
        autoBumpCronExpression: "0 0 1 1 *",
        catalogReview: { resolveCatalogProposal },
      });
      try {
        await handles.runAutoBumpNow();
        expect(resolveCatalogProposal).toHaveBeenCalledOnce();
      } finally {
        handles.stop();
      }
    });
    it.each([
      ["no branch is configured", "", "main"],
      ["a branch is configured", "release", "release"],
    ])("proposes from the right branch when %s", async (_name, configured, expected) => {
      vi.stubEnv("TRANSITOUS_AUTO_BUMP_BRANCH", configured);
      const resolveCatalogProposal = vi.fn(async () => ({
        proposalId: "00000000-0000-4000-8000-000000000001",
      })) as unknown as NonNullable<CronSetupOptions["catalogReview"]>["resolveCatalogProposal"];
      const handles = setupCron({
        dataDir,
        countries: [],
        store: {} as never,
        singleFlight: makeController(),
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        syncCronExpression: "disabled",
        feedProxyReloadCronExpression: "disabled",
        stalenessCheckCronExpression: "disabled",
        autoBumpCronExpression: "0 0 1 1 *",
        catalogReview: { resolveCatalogProposal },
      });
      try {
        await handles.runAutoBumpNow();
        expect(resolveCatalogProposal).toHaveBeenCalledWith({
          branch: expected,
          actor: { trigger: "cron" },
        });
      } finally {
        handles.stop();
        vi.unstubAllEnvs();
      }
    });
    it("refuses scheduled proposals when the installed paired resolver is unavailable", async () => {
      const handles = setupCron({
        dataDir,
        countries: [],
        store: {} as never,
        singleFlight: makeController(),
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        syncCronExpression: "disabled",
        feedProxyReloadCronExpression: "disabled",
        stalenessCheckCronExpression: "disabled",
        autoBumpCronExpression: "0 0 1 1 *",
      });
      try {
        await expect(handles.runAutoBumpNow()).rejects.toThrow(/paired catalog resolver/i);
      } finally {
        handles.stop();
      }
    });
  });

  it("reloads the feed-proxy when default.conf is newer than the last reload", async () => {
    const confDir = join(dataDir, "motis-feed-proxy", "conf");
    mkdirSync(confDir, { recursive: true });
    const confPath = join(confDir, "default.conf");
    writeFileSync(confPath, "server { listen 80; }\n", "utf-8");

    const reload = vi.fn().mockResolvedValue(undefined);

    const handles = setupCron({
      dataDir,
      countries: [],
      store: {} as never,
      singleFlight: makeController(),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      syncCronExpression: "disabled",
      feedProxyReloadCronExpression: "0 0 1 1 *",
      executionReceiver: receiverFixture({
        admitMaintenance: async () => {
          await reload();
          return receipt({ kind: "transit-maintenance" });
        },
      }),
    });

    // First run: file exists, no previous reload, so we should reload.
    await handles.runFeedProxyReloadNow();
    expect(reload).toHaveBeenCalledTimes(1);

    // Second run with no mtime change: should NOT reload.
    await handles.runFeedProxyReloadNow();
    expect(reload).toHaveBeenCalledTimes(1);

    // Bump mtime forward and re-run: should reload again.
    const future = Date.now() / 1000 + 60;
    utimesSync(confPath, future, future);
    await handles.runFeedProxyReloadNow();
    expect(reload).toHaveBeenCalledTimes(2);

    handles.stop();
  });

  it("does nothing when default.conf does not exist", async () => {
    const reload = vi.fn().mockResolvedValue(undefined);
    const handles = setupCron({
      dataDir,
      countries: [],
      store: {} as never,
      singleFlight: makeController(),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      syncCronExpression: "disabled",
      feedProxyReloadCronExpression: "0 0 1 1 *",
      executionReceiver: receiverFixture({
        admitMaintenance: async () => {
          await reload();
          return receipt({ kind: "transit-maintenance" });
        },
      }),
    });
    await handles.runFeedProxyReloadNow();
    expect(reload).not.toHaveBeenCalled();
    handles.stop();
  });

  describe("traffic-live cron", () => {
    function baseOptions(extra: Partial<CronSetupOptions>): CronSetupOptions {
      return {
        dataDir,
        countries: [],
        store: {} as never,
        singleFlight: makeController(),
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        syncCronExpression: "disabled",
        feedProxyReloadCronExpression: "disabled",
        readTrafficGraphState: async () => ({
          generation: "fixture-engine-epoch",
          engineBootId: "fixture-engine-boot",
        }),
        ...extra,
      };
    }

    const roadConditionsFeed = JSON.stringify({
      "road-conditions-feed": [
        {
          serviceId: "openconditions-ingest",
          url: "http://openmapx-openconditions-ingest:4100",
        },
      ],
    });
    afterEach(() => vi.unstubAllEnvs());

    it("is not scheduled when OPENMAPX_CAPABILITY_ENDPOINTS names no road-conditions feed, even with a valid cron expression", () => {
      vi.stubEnv("OPENMAPX_CAPABILITY_ENDPOINTS", "{}");
      const info = vi.fn();
      const handles = setupCron(
        baseOptions({
          trafficLiveCronExpression: "0 0 1 1 *",
          trafficPredictedCronExpression: "0 0 1 1 *",
          logger: { info, warn: () => {}, error: () => {} },
        }),
      );
      expect(handles.trafficLiveCron).toBeNull();
      expect(info).toHaveBeenCalledWith(
        "traffic-live: disabled (no road-conditions feed service installed)",
      );
      expect(info).toHaveBeenCalledWith(
        "traffic-predicted: disabled (no road-conditions feed service installed)",
      );
      handles.stop();
    });

    it("respects TRAFFIC_LIVE_CRON=disabled by returning a null trafficLiveCron", () => {
      const handles = setupCron(
        baseOptions({
          trafficLiveCronExpression: "disabled",
          roadConditionsFeedUrl: "http://road-conditions-feed:4100",
        }),
      );
      expect(handles.trafficLiveCron).toBeNull();
      handles.stop();
    });

    it("schedules the cron once both a schedule and OPENMAPX_CAPABILITY_ENDPOINTS are configured", () => {
      vi.stubEnv("OPENMAPX_CAPABILITY_ENDPOINTS", roadConditionsFeed);
      const handles = setupCron(baseOptions({ trafficLiveCronExpression: "0 0 1 1 *" }));
      expect(handles.trafficLiveCron).not.toBeNull();
      handles.stop();
    });

    it("keeps live updates available without scheduling bakes after a feed is configured", async () => {
      vi.stubEnv("OPENMAPX_CAPABILITY_ENDPOINTS", roadConditionsFeed);
      vi.stubEnv("TRAFFIC_PREDICTED_CRON", "0 0 1 1 *");
      const handles = setupCron(baseOptions({ trafficLiveCronExpression: "0 0 1 1 *" }));
      try {
        expect(handles.trafficLiveCron).not.toBeNull();
        expect(handles.trafficPredictedCron).toBeNull();
        vi.mocked(startLocalDataExecution).mockClear();
        await handles.runTrafficPredictedNow();
        expect(startLocalDataExecution).not.toHaveBeenCalled();
      } finally {
        handles.stop();
      }
    });

    it("fetches the CSV, loads waysToEdges, writes live traffic, and logs the match rate", async () => {
      const fetchLiveTrafficCsv = vi
        .fn()
        .mockResolvedValue(
          "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n123,f,50,60,moderate,0,1,",
        );
      const waysToEdges = new Map([[123, [{ forward: true, level: 0, tile: 1, index: 0 }]]]);
      const loadWaysToEdges = vi.fn().mockResolvedValue(waysToEdges);
      const writeLiveTraffic = vi.fn().mockResolvedValue({
        written: 1,
        matched: 1,
        total: 1,
        outOfBounds: 0,
        closedEdges: 0,
        cappedEdges: 0,
        overridesUnresolved: 0,
        appliedObservationIds: [],
      });
      const infoLog = vi.fn();

      const handles = setupCron(
        baseOptions({
          trafficLiveCronExpression: "0 0 1 1 *",
          roadConditionsFeedUrl: "http://road-conditions-feed:4100",
          trafficTarPath: "/data/osm/traffic.tar",
          fetchLiveTrafficCsv,
          fetchConditionsJson: async () => '{"schema_version":2,"complete":true,"conditions":[]}',
          loadWaysToEdges,
          writeLiveTraffic,
          logger: { info: infoLog, warn: () => {}, error: () => {} },
        }),
      );

      await handles.trafficLive.run();

      expect(fetchLiveTrafficCsv).toHaveBeenCalledTimes(1);
      expect(loadWaysToEdges).toHaveBeenCalledTimes(1);
      expect(writeLiveTraffic).toHaveBeenCalledWith(
        expect.objectContaining({
          tarPath: "/data/osm/traffic.tar",
          csv: "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n123,f,50,60,moderate,0,1,",
          waysToEdges,
          statePath: join(dataDir, "traffic", "live-state.json"),
          evidencePath: join(dataDir, "traffic", "publication-evidence.json"),
        }),
      );
      expect(infoLog).toHaveBeenCalledWith(
        "traffic-live: cycle complete",
        expect.objectContaining({
          written: 1,
          matched: 1,
          total: 1,
          matchRatePct: 100,
          outOfBounds: 0,
        }),
      );

      handles.stop();
    });

    it("schedules guarded maintenance in the same live cycle when the engine epoch is missing", async () => {
      const ensureTrafficExtract = vi.fn().mockResolvedValue({ built: true });
      const handles = setupCron(
        baseOptions({
          roadConditionsFeedUrl: "http://road-conditions-feed:4100",
          trafficLiveCronExpression: "disabled",
          fetchLiveTrafficCsv: async () =>
            "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n",
          fetchConditionsJson: async () => '{"schema_version":2,"complete":true,"conditions":[]}',
          loadWaysToEdges: async () => new Map(),
          writeLiveTraffic: vi.fn().mockResolvedValue({
            written: 0,
            matched: 0,
            total: 0,
            outOfBounds: 0,
            closedEdges: 0,
            cappedEdges: 0,
            overridesUnresolved: 0,
            appliedObservationIds: [],
          }),
          readTrafficGraphState: async () => {
            throw new Error("engine epoch missing");
          },
          isTrafficExtractStale: vi.fn().mockResolvedValue(true),
          ensureTrafficExtract,
        }),
      );

      await handles.trafficLive.run();
      await vi.waitFor(() => expect(ensureTrafficExtract).toHaveBeenCalledOnce());

      handles.stop();
    });

    it("skips the cycle without fetching when OPENMAPX_CAPABILITY_ENDPOINTS names no feed (direct trafficLive.run call)", async () => {
      vi.stubEnv("OPENMAPX_CAPABILITY_ENDPOINTS", "{}");
      const fetchLiveTrafficCsv = vi.fn();
      const handles = setupCron(baseOptions({ fetchLiveTrafficCsv }));

      await handles.trafficLive.run();

      expect(fetchLiveTrafficCsv).not.toHaveBeenCalled();
      handles.stop();
    });

    it("leaves the Valhalla traffic extract alone when no traffic writer can use it", async () => {
      const ensureTrafficExtract = vi.fn().mockResolvedValue({ built: true });
      const isTrafficExtractStale = vi.fn().mockResolvedValue(true);
      const handles = setupCron(
        baseOptions({ roadConditionsFeedUrl: "", ensureTrafficExtract, isTrafficExtractStale }),
      );

      await handles.runTrafficExtractStartupNow();
      await handles.runTrafficExtractGuardNow();

      // A rebuild on a host without Valhalla fails after its first effect and
      // keeps the Valhalla target held, refusing later service starts.
      expect(ensureTrafficExtract).not.toHaveBeenCalled();
      expect(isTrafficExtractStale).not.toHaveBeenCalled();
      handles.stop();
    });

    it("bootstraps the way-to-edge map on startup when it is missing", async () => {
      const prev = process.env.DATA_DIR;
      // The map path derives from DATA_DIR; a fresh tmp dir has no traffic/ subdir.
      process.env.DATA_DIR = dataDir;
      try {
        const getCoveredWayIds = vi.fn().mockResolvedValue(new Set([123]));
        const refreshWaysToEdges = vi.fn().mockResolvedValue({ wayCount: 1, edgeCount: 2 });
        const handles = setupCron(
          baseOptions({
            roadConditionsFeedUrl: "http://road-conditions-feed:4100",
            ensureTrafficExtract: vi.fn().mockResolvedValue({ built: false }),
            getCoveredWayIds,
            refreshWaysToEdges,
          }),
        );

        await handles.runTrafficExtractStartupNow();

        expect(getCoveredWayIds).toHaveBeenCalledTimes(1);
        expect(refreshWaysToEdges).toHaveBeenCalledWith(new Set([123]), expect.anything());
        handles.stop();
      } finally {
        if (prev === undefined) delete process.env.DATA_DIR;
        else process.env.DATA_DIR = prev;
      }
    });

    it("refreshes the way-to-edge map on the guard run even when no rebuild was needed", async () => {
      const refreshWaysToEdges = vi.fn().mockResolvedValue({ wayCount: 1, edgeCount: 2 });
      const handles = setupCron(
        baseOptions({
          roadConditionsFeedUrl: "http://road-conditions-feed:4100",
          isTrafficExtractStale: vi.fn().mockResolvedValue(false),
          ensureTrafficExtract: vi.fn().mockResolvedValue({ built: false }),
          getCoveredWayIds: vi.fn().mockResolvedValue(new Set([123])),
          refreshWaysToEdges,
        }),
      );

      await handles.runTrafficExtractGuardNow();

      // The map's key set tracks the OpenConditions feed, which grows without
      // the graph changing. Gating this on a rebuild let it run months stale.
      expect(refreshWaysToEdges).toHaveBeenCalledWith(new Set([123]), expect.anything());
      handles.stop();
    });

    it("still refreshes the map when the staleness check itself throws", async () => {
      const refreshWaysToEdges = vi.fn().mockResolvedValue({ wayCount: 1, edgeCount: 2 });
      const handles = setupCron(
        baseOptions({
          roadConditionsFeedUrl: "http://road-conditions-feed:4100",
          isTrafficExtractStale: vi.fn().mockRejectedValue(new Error("docker gone")),
          ensureTrafficExtract: vi.fn().mockResolvedValue({ built: false }),
          getCoveredWayIds: vi.fn().mockResolvedValue(new Set([123])),
          refreshWaysToEdges,
        }),
      );

      await handles.runTrafficExtractGuardNow();

      expect(refreshWaysToEdges).toHaveBeenCalledTimes(1);
      handles.stop();
    });

    it.each(["g1", "g2", undefined])(
      "rechecks an existing filtered map from %s after a watchdog rebuild during downtime",
      async (graphGeneration) => {
        const prev = process.env.DATA_DIR;
        process.env.DATA_DIR = dataDir;
        try {
          mkdirSync(join(dataDir, "traffic"), { recursive: true });
          writeFileSync(
            join(dataDir, "traffic", "ways_to_edges.json"),
            JSON.stringify({ graphGeneration, ways: { "123": [] } }),
          );
          const graph = join(dataDir, "valhalla", "osm-pbf");
          mkdirSync(graph, { recursive: true });
          writeFileSync(
            join(graph, "traffic-generations.json"),
            JSON.stringify({
              schemaVersion: 1,
              graphGeneration: "g2",
              extractGeneration: "g2",
              waysToEdgesGeneration: "g2",
            }),
          );
          const refreshWaysToEdges = vi.fn().mockResolvedValue({ wayCount: 1, edgeCount: 1 });
          const handles = setupCron(
            baseOptions({
              roadConditionsFeedUrl: "http://road-conditions-feed:4100",
              ensureTrafficExtract: vi.fn().mockResolvedValue({ built: false }),
              getCoveredWayIds: vi.fn().mockResolvedValue(new Set([123])),
              refreshWaysToEdges,
            }),
          );

          await handles.runTrafficExtractStartupNow();

          expect(refreshWaysToEdges).toHaveBeenCalledTimes(graphGeneration === "g2" ? 0 : 1);
          handles.stop();
        } finally {
          if (prev === undefined) delete process.env.DATA_DIR;
          else process.env.DATA_DIR = prev;
        }
      },
    );

    it("refreshes an existing map after startup maintenance rebuilds the graph", async () => {
      const prev = process.env.DATA_DIR;
      process.env.DATA_DIR = dataDir;
      try {
        mkdirSync(join(dataDir, "traffic"), { recursive: true });
        writeFileSync(join(dataDir, "traffic", "ways_to_edges.json"), "{}");
        const refreshWaysToEdges = vi.fn().mockResolvedValue({ wayCount: 1, edgeCount: 2 });
        const handles = setupCron(
          baseOptions({
            roadConditionsFeedUrl: "http://road-conditions-feed:4100",
            ensureTrafficExtract: vi.fn().mockResolvedValue({ built: true }),
            getCoveredWayIds: vi.fn().mockResolvedValue(new Set([123])),
            refreshWaysToEdges,
          }),
        );

        await handles.runTrafficExtractStartupNow();

        expect(refreshWaysToEdges).toHaveBeenCalledWith(new Set([123]), expect.anything());
        handles.stop();
      } finally {
        if (prev === undefined) delete process.env.DATA_DIR;
        else process.env.DATA_DIR = prev;
      }
    });

    it("skips the startup map bootstrap when no covered-way-id source is configured", async () => {
      const prev = process.env.DATA_DIR;
      process.env.DATA_DIR = dataDir;
      try {
        const refreshWaysToEdges = vi.fn();
        const handles = setupCron(
          baseOptions({
            roadConditionsFeedUrl: "http://road-conditions-feed:4100",
            ensureTrafficExtract: vi.fn().mockResolvedValue({ built: false }),
            refreshWaysToEdges,
          }),
        );

        await handles.runTrafficExtractStartupNow();

        expect(refreshWaysToEdges).not.toHaveBeenCalled();
        handles.stop();
      } finally {
        if (prev === undefined) delete process.env.DATA_DIR;
        else process.env.DATA_DIR = prev;
      }
    });
  });
});

describe("single-flight latch", () => {
  it("holds one sync until it is marked finished", () => {
    const controller = createSingleFlightController();
    expect(controller.reserveOwned("job-1")).toBe(true);
    expect(controller.reserveOwned("job-2")).toBe(false);
    controller.markSyncFinished("job-2");
    expect(controller.getInflight()?.jobId).toBe("job-1");
    controller.markSyncFinished("job-1");
    expect(controller.reserveOwned("job-2")).toBe(true);
  });
});

describe("awaitInflightSync", () => {
  it("returns 'finished' immediately when nothing is in-flight", async () => {
    const controller = createSingleFlightController();
    const status = await awaitInflightSync(controller, 100);
    expect(status).toBe("finished");
  });

  it("times out when the inflight flag is never cleared", async () => {
    const controller = createSingleFlightController();
    controller.reserveOwned("job-1");
    const status = await awaitInflightSync(controller, 150, 25);
    expect(status).toBe("timeout");
  });
});
