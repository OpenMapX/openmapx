import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CronSetupOptions, setupCron } from "../../src/cron.js";
import { DataConfigurationMaintenanceBusy } from "../../src/jobs/execution/store.js";
import { createSingleFlightController } from "../../src/jobs/transitous/single-flight.js";
import { dataReceipt, receiverFixture } from "../helpers/execution-receiver.js";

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

describe("Overture cron durable ownership", () => {
  let dataDir: string;
  const started: ReturnType<typeof setupCron>[] = [];
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  function start(extra: Partial<CronSetupOptions> = {}) {
    // This collaborator is never used to start data work: the receiver owns it.
    const singleFlight = createSingleFlightController();
    const handles = setupCron({
      dataDir,
      countries: [],
      store: {} as never,
      singleFlight,
      logger,
      syncCronExpression: "disabled",
      feedProxyReloadCronExpression: "disabled",
      stalenessCheckCronExpression: "disabled",
      trafficExtractCronExpression: "disabled",
      trafficLiveCronExpression: "disabled",
      trafficPredictedCronExpression: "disabled",
      overtureCronExpression: "disabled",
      overtureConflationRetryCronExpression: "disabled",
      executionReceiver: receiverFixture(),
      overtureRegion: "europe/germany/berlin",
      discoverOvertureRelease: async () => "2026-07-22.0",
      getInstalledOvertureRelease: async () => "2026-06-17.0",
      overtureLinksOutstanding: async () => true,
      runStalenessCheck: async () => {},
      githubIssueSink: null,
      ...extra,
    });
    started.push(handles);
    return handles;
  }
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "omx-overture-owned-cron-"));
    vi.clearAllMocks();
  });
  afterEach(() => {
    for (const h of started.splice(0)) h.stop();
    rmSync(dataDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });
  it("leaves both schedules off when disabled", () => {
    const h = start({ overtureEnabled: false });
    expect(h.overtureCron).toBeNull();
    expect(h.overtureConflationRetryCron).toBeNull();
  });
  it("honors schedule disable sentinels", () => {
    const h = start({ overtureEnabled: true });
    expect(h.overtureCron).toBeNull();
  });
  it("registers the enabled release schedule", () => {
    expect(
      start({ overtureEnabled: true, overtureCronExpression: "0 5 1 * *" }).overtureCron,
    ).not.toBeNull();
  });
  it("keeps the default release check off the minute of the daily traffic guard", () => {
    vi.stubEnv("OVERTURE_SYNC_CRON", "");
    vi.stubEnv("TRAFFIC_EXTRACT_CRON", "");
    const h = start({
      overtureEnabled: true,
      overtureCronExpression: undefined,
      trafficExtractCronExpression: undefined,
    });
    const from = new Date("2026-10-19T12:00:00Z"); // Monday
    const sync = h.overtureCron?.nextRun(from);
    expect(sync?.getDay()).toBe(2);
    expect(sync).not.toEqual(h.trafficExtractCron?.nextRun(from));
  });
  it("registers the enabled independent retry", () => {
    expect(
      start({ overtureEnabled: true, overtureConflationRetryCronExpression: "*/15 * * * *" })
        .overtureConflationRetryCron,
    ).not.toBeNull();
  });
  it("uses the environment opt-in", () => {
    vi.stubEnv("OVERTURE_ENABLED", "true");
    expect(start({ overtureCronExpression: "0 5 1 * *" }).overtureCron).not.toBeNull();
  });
  it("admits the actual typed sync once with the cron actor and observes its original identity", async () => {
    const admitted = dataReceipt({ status: "running", publication: "unknown" }),
      admitLocal = vi.fn(async () => admitted),
      inspect = vi.fn(async () => dataReceipt()),
      staleness = vi.fn(async () => {}),
      cancel = vi.fn();
    const h = start({
      executionReceiver: receiverFixture({ admitLocal, inspect, requestCancel: cancel }),
      runStalenessCheck: staleness,
    });
    await h.runOvertureNow();
    expect(admitLocal).toHaveBeenCalledExactlyOnceWith(
      { kind: "overture-sync", region: "europe/germany/berlin" },
      { trigger: "cron" },
    );
    expect(inspect).toHaveBeenCalledExactlyOnceWith(admitted.id);
    expect(staleness).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
  });
  it("keeps partial Places publication visible while the independent link stage is incomplete", async () => {
    const staleness = vi.fn(async () => {});
    const h = start({
      executionReceiver: receiverFixture({
        admitLocal: async () =>
          dataReceipt({
            status: "partially_succeeded",
            result: {
              kind: "overture-sync",
              region: "europe/germany/berlin",
              release: "2026-07-22.0",
              metrics: { processed: 0 },
            },
          }),
      }),
      runStalenessCheck: staleness,
    });
    await h.runOvertureNow();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("link rebuild remains incomplete"),
      expect.objectContaining({ jobId: expect.any(String) }),
    );
    expect(staleness).toHaveBeenCalledOnce();
  });
  it("does not re-import an installed release, and delegates link retry to its own durable worker", async () => {
    const admitLocal = vi.fn(async () => dataReceipt({ kind: "overture-conflate" }));
    const h = start({
      getInstalledOvertureRelease: async () => "2026-07-22.0",
      executionReceiver: receiverFixture({ admitLocal }),
    });
    await h.runOvertureNow();
    expect(admitLocal).toHaveBeenCalledExactlyOnceWith(
      { kind: "overture-conflate", region: "europe/germany/berlin" },
      { trigger: "cron" },
    );
  });
  it("does not import a release that the job it waited for has installed", async () => {
    vi.useFakeTimers();
    try {
      const getInstalledOvertureRelease = vi
        .fn(async () => "2026-07-22.0")
        .mockResolvedValueOnce("2026-06-17.0");
      const admitLocal = vi
        .fn(async () => dataReceipt({ kind: "overture-conflate" }))
        .mockImplementationOnce(async () => {
          throw new DataConfigurationMaintenanceBusy();
        });
      const run = start({
        getInstalledOvertureRelease,
        executionReceiver: receiverFixture({ admitLocal }),
      }).runOvertureNow();
      await vi.advanceTimersByTimeAsync(60_000);
      await run;
      expect(admitLocal.mock.calls).toEqual([
        [{ kind: "overture-sync", region: "europe/germany/berlin" }, { trigger: "cron" }],
        [{ kind: "overture-conflate", region: "europe/germany/berlin" }, { trigger: "cron" }],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not downgrade an installed newer release", async () => {
    const admitLocal = vi.fn(async () => dataReceipt({ kind: "overture-conflate" }));
    const h = start({
      getInstalledOvertureRelease: async () => "2026-08-19.0",
      executionReceiver: receiverFixture({ admitLocal }),
    });
    await h.runOvertureNow();
    expect(admitLocal).toHaveBeenCalledExactlyOnceWith(
      { kind: "overture-conflate", region: "europe/germany/berlin" },
      { trigger: "cron" },
    );
  });
  it("retries links without catalogue discovery or a Places import", async () => {
    const discover = vi.fn(async () => {
        throw Error("STAC unavailable");
      }),
      admitLocal = vi.fn(async () => dataReceipt({ kind: "overture-conflate" }));
    const h = start({
      discoverOvertureRelease: discover,
      executionReceiver: receiverFixture({ admitLocal }),
    });
    await h.runOvertureConflationRetryNow();
    expect(discover).not.toHaveBeenCalled();
    expect(admitLocal).toHaveBeenCalledExactlyOnceWith(
      { kind: "overture-conflate", region: "europe/germany/berlin" },
      { trigger: "cron" },
    );
  });
  it("skips link retry without an installed release", async () => {
    const admitLocal = vi.fn();
    await start({
      getInstalledOvertureRelease: async () => null,
      executionReceiver: receiverFixture({ admitLocal }),
    }).runOvertureConflationRetryNow();
    expect(admitLocal).not.toHaveBeenCalled();
  });
  it("starts no job while the links are complete", async () => {
    const admitLocal = vi.fn();
    const outstanding = vi.fn(async () => false);
    const h = start({
      getInstalledOvertureRelease: async () => "2026-07-22.0",
      overtureLinksOutstanding: outstanding,
      executionReceiver: receiverFixture({ admitLocal }),
    });
    await h.runOvertureConflationRetryNow();
    await h.runOvertureNow();
    expect(outstanding).toHaveBeenCalledWith("europe/germany/berlin");
    expect(admitLocal).not.toHaveBeenCalled();
  });
  it("asks for the installed release of the configured region and imports a new region", async () => {
    vi.stubEnv("OPENMAPX_REGION", "europe/monaco");
    const installed = vi.fn(async () => null),
      admitLocal = vi.fn(async () => dataReceipt({ kind: "overture-sync" }));
    const h = start({
      overtureRegion: undefined,
      getInstalledOvertureRelease: installed,
      executionReceiver: receiverFixture({ admitLocal }),
    });
    await h.runOvertureNow();
    expect(installed).toHaveBeenCalledExactlyOnceWith("europe/monaco");
    expect(admitLocal).toHaveBeenCalledExactlyOnceWith(
      { kind: "overture-sync", region: "europe/monaco" },
      { trigger: "cron" },
    );
  });
  it("does not import its earlier region once the host has applied another one", async () => {
    const applied = join(dataDir, "state/data-manager/applied");
    mkdirSync(applied, { recursive: true });
    // Without facts, the host has put back a configuration of an earlier release.
    const publish = (region: string | null, facts = true) =>
      writeFileSync(
        join(applied, "plan.json"),
        JSON.stringify({
          revisionId: `cfg1_${"a".repeat(43)}`,
          region,
          plan: [],
          ...(facts && {
            facts: { version: 1, enabled: [], countries: [], region, basemap: "build" },
          }),
        }),
      );
    const admitLocal = vi.fn(async () => dataReceipt({ kind: "overture-sync" }));
    const installed = vi.fn(async (): Promise<string | null> => null);
    const h = start({
      configurationInfraDir: dataDir,
      getInstalledOvertureRelease: installed,
      executionReceiver: receiverFixture({ admitLocal }),
    });
    for (const facts of [true, false])
      for (const region of ["europe/monaco", null]) {
        publish(region, facts);
        await h.runOvertureNow();
      }
    // The host can also finish the change while this run looks up what is installed.
    publish("europe/germany/berlin");
    installed.mockImplementationOnce(async () => {
      publish("europe/monaco");
      return null;
    });
    await h.runOvertureNow();
    expect(admitLocal).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("the region has changed"));

    publish("europe/germany/berlin");
    await h.runOvertureNow();
    expect(admitLocal).toHaveBeenCalledOnce();
  });
  it.each(["", " "])("does nothing without a region (OPENMAPX_REGION=%j)", async (region) => {
    vi.stubEnv("OPENMAPX_REGION", region);
    const discover = vi.fn(async () => "2026-07-22.0"),
      admitLocal = vi.fn(async () => dataReceipt());
    const h = start({
      overtureEnabled: true,
      overtureRegion: undefined,
      overtureCronExpression: "0 5 1 * *",
      overtureConflationRetryCronExpression: "*/15 * * * *",
      discoverOvertureRelease: discover,
      hasOutdatedOverturePlaces: async () => true,
      executionReceiver: receiverFixture({ admitLocal }),
    });
    expect(h.overtureCron).toBeNull();
    expect(h.overtureConflationRetryCron).toBeNull();
    await h.runOvertureStartupNow();
    await h.runOvertureNow();
    await h.runOvertureConflationRetryNow();
    expect(discover).not.toHaveBeenCalled();
    expect(admitLocal).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expect(
      logger.info.mock.calls.filter(([message]) => String(message).includes("OPENMAPX_REGION")),
    ).toHaveLength(1);
  });
  it("re-imports at startup the places an older builder wrote", async () => {
    const admitLocal = vi.fn(async () => dataReceipt({ kind: "overture-sync" }));
    await start({
      getInstalledOvertureRelease: async () => null,
      hasOutdatedOverturePlaces: async () => true,
      executionReceiver: receiverFixture({ admitLocal }),
    }).runOvertureStartupNow();
    expect(admitLocal).toHaveBeenCalledExactlyOnceWith(
      { kind: "overture-sync", region: "europe/germany/berlin" },
      { trigger: "cron" },
    );
  });
  it("only retries links at startup when the places are current", async () => {
    const admitLocal = vi.fn(async () => dataReceipt({ kind: "overture-conflate" }));
    await start({
      hasOutdatedOverturePlaces: async () => false,
      executionReceiver: receiverFixture({ admitLocal }),
    }).runOvertureStartupNow();
    expect(admitLocal).toHaveBeenCalledExactlyOnceWith(
      { kind: "overture-conflate", region: "europe/germany/berlin" },
      { trigger: "cron" },
    );
  });
  it("contains failed or unavailable admission without publication or a success check", async () => {
    const staleness = vi.fn(async () => {}),
      admitLocal = vi.fn(async () => {
        throw Error("Data execution runtime is closed");
      });
    const h = start({
      executionReceiver: receiverFixture({ admitLocal }),
      runStalenessCheck: staleness,
    });
    await expect(h.runOvertureNow()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalled();
    expect(staleness).not.toHaveBeenCalled();
    await expect(start({ executionReceiver: undefined }).runOvertureNow()).resolves.toBeUndefined();
  });
});
