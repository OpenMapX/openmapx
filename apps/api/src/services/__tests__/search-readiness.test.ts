import { capturePhotonBackup, photonSearchInfo } from "@openmapx/integration-framework";
import { afterEach, expect, it, vi } from "vitest";
import { refreshSearchReadiness, selectSearchEngines } from "../search-readiness";

const config = { overpassChMode: "outage", overpassChPlan: "paid-approved", overpassChKey: "test" };
const engines = { tachyon: "http://openmapx-tachyon:8789", photon: null };
afterEach(() => {
  selectSearchEngines({ tachyon: null, photon: null }, false);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it("only reports live inventory and expires outage approval without probing any hosted recipient", async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn().mockResolvedValueOnce(
    Response.json({
      ready: true,
      index: {
        shards: [
          { cc: "de", data: "2026-01-01" },
          { cc: "world", data: "" },
        ],
      },
    }),
  );
  vi.stubGlobal("fetch", fetcher);
  selectSearchEngines(engines, false);
  await refreshSearchReadiness();
  expect(fetcher).not.toHaveBeenCalled();
  selectSearchEngines(engines, true);
  await Promise.all([refreshSearchReadiness(), refreshSearchReadiness()]);
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(
    engines.tachyon + "/health",
    expect.objectContaining({ redirect: "error" }),
  );
  expect(photonSearchInfo(config)).toMatchObject({ countries: ["DE"], towns: true });
  const outage = capturePhotonBackup(config, "outage");
  expect(outage()).toBeDefined();
  vi.advanceTimersByTime(16000);
  expect(outage()).toBeUndefined();
  expect(photonSearchInfo(config)?.countries).toBeUndefined();
});
it("renews a report that is about to expire without holding up the request", async () => {
  vi.useFakeTimers();
  const report = (cc: string) =>
    Response.json({ ready: true, index: { shards: [{ cc, data: "2026-01-01" }] } });
  const renewal = Promise.withResolvers<Response>();
  const fetcher = vi.fn().mockResolvedValueOnce(report("de")).mockReturnValue(renewal.promise);
  vi.stubGlobal("fetch", fetcher);
  selectSearchEngines(engines, true);
  await refreshSearchReadiness();

  vi.advanceTimersByTime(5_000);
  await refreshSearchReadiness();
  expect(fetcher).toHaveBeenCalledTimes(1);

  vi.advanceTimersByTime(9_000);
  await refreshSearchReadiness();
  await refreshSearchReadiness();
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(photonSearchInfo(config)?.countries).toEqual(["DE"]);

  vi.advanceTimersByTime(1_200);
  const expired = refreshSearchReadiness();
  expect(photonSearchInfo(config)?.countries).toBeUndefined();
  renewal.resolve(report("fr"));
  await expired;
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(photonSearchInfo(config)?.countries).toEqual(["FR"]);
});
it("ignores a successful response after service removal", async () => {
  const pending = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => pending.promise),
  );
  selectSearchEngines(engines, true);
  const started = refreshSearchReadiness();
  selectSearchEngines({ tachyon: null, photon: null }, true);
  pending.resolve(Response.json({ ready: true, index: { shards: [{ cc: "de", data: "" }] } }));
  await started;
  expect(photonSearchInfo(config)).toBeUndefined();
});
