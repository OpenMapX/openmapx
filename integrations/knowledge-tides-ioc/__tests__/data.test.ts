import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveExtrema, dropSpikes, fetchObservations, reformatIocTime } from "../index.js";

// The IOC Sea Level Monitoring API returns raw gauge observations (metres) with
// UTC timestamps that carry no zone marker. These tests pin the timestamp
// reformatting, the sensor-selection / sort in `fetchObservations`, and the
// metres→feet conversion applied to the derived high/low extrema.

function mockOk(data: unknown) {
  return Response.json(data);
}

let mockFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockFetch = vi.fn();
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("reformatIocTime", () => {
  it("converts a space-separated UTC stamp to ISO-8601 with a Z marker", () => {
    expect(reformatIocTime("2026-05-17 22:30:00")).toBe("2026-05-17T22:30:00Z");
  });

  it("handles a minute-only stamp", () => {
    expect(reformatIocTime("2026-05-17 22:30")).toBe("2026-05-17T22:30Z");
  });

  it("returns the input unchanged when it does not match the expected shape", () => {
    expect(reformatIocTime("garbage")).toBe("garbage");
  });
});

describe("fetchObservations", () => {
  it("selects the most-populated sensor, drops non-finite levels, and sorts by time", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk([
        // prs sensor: only one point — should be discarded as less populated.
        { sensor: "prs", stime: "2026-05-17 22:00:00", slevel: 9.9 },
        // rad sensor: three valid points, supplied out of order.
        { sensor: "rad", stime: "2026-05-17 22:30:00", slevel: 1.2 },
        { sensor: "rad", stime: "2026-05-17 22:00:00", slevel: 1.0 },
        { sensor: "rad", stime: "2026-05-17 22:45:00", slevel: 1.3 },
        // a non-finite reading on the winning sensor must be filtered out.
        { sensor: "rad", stime: "2026-05-17 22:15:00", slevel: Number.NaN },
      ]),
    );

    const obs = await fetchObservations("acld");

    expect(String(mockFetch.mock.calls[0]?.[0])).toMatch(
      /^https:\/\/www\.ioc-sealevelmonitoring\.org\/service\.php\?/,
    );

    expect(obs.map((p) => p.sensor)).toEqual(["rad", "rad", "rad"]);
    expect(obs.map((p) => p.stime)).toEqual([
      "2026-05-17 22:00:00",
      "2026-05-17 22:30:00",
      "2026-05-17 22:45:00",
    ]);
    expect(obs.map((p) => p.slevel)).toEqual([1.0, 1.2, 1.3]);
  });

  it("skips a battery sensor that has more readings than the sea-level sensor", async () => {
    // Shape of `alex3` (Alexandria): the battery logs extra duplicate samples.
    mockFetch.mockResolvedValueOnce(
      mockOk([
        { slevel: 4.03, stime: "2026-10-30 18:26:00", sensor: "bat" },
        { slevel: 4.03, stime: "2026-10-30 18:26:00", sensor: "bat" },
        { slevel: 4.02, stime: "2026-10-30 18:27:00", sensor: "bat" },
        { slevel: -1.657, stime: "2026-10-30 18:25:00", sensor: "pwl" },
        { slevel: -1.653, stime: "2026-10-30 18:26:00", sensor: "pwl" },
      ]),
    );

    const obs = await fetchObservations("alex3");

    expect(obs.map((p) => [p.sensor, p.slevel])).toEqual([
      ["pwl", -1.657],
      ["pwl", -1.653],
    ]);
  });

  it("skips a battery sensor listed first with as many readings", async () => {
    // Shape of `amor`: the battery and radar report every minute.
    mockFetch.mockResolvedValueOnce(
      mockOk([
        { slevel: 0, stime: "2026-10-30 18:25:00", sensor: "bat" },
        { slevel: 0, stime: "2026-10-30 18:26:00", sensor: "bat" },
        { slevel: -0.178, stime: "2026-10-30 18:25:00", sensor: "rad" },
        { slevel: -0.172, stime: "2026-10-30 18:26:00", sensor: "rad" },
      ]),
    );

    const obs = await fetchObservations("amor");

    expect(obs.map((p) => p.sensor)).toEqual(["rad", "rad"]);
  });

  it("returns nothing when only non-sea-level sensors report", async () => {
    // `tara1` lists air pressure and battery beside its radar.
    mockFetch.mockResolvedValueOnce(
      mockOk([
        { slevel: 1.0182, stime: "2026-10-30 18:25:00", sensor: "atm" },
        { slevel: 1.0182, stime: "2026-10-30 18:31:00", sensor: "atm" },
        { slevel: 0.012, stime: "2026-10-30 18:25:00", sensor: "bat" },
      ]),
    );

    expect(await fetchObservations("tara1")).toEqual([]);
  });

  it("breaks a tie between sea-level sensors by IOC's sensor-type preference", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk([
        { slevel: 0.2, stime: "2026-10-30 18:25:00", sensor: "pr1" },
        { slevel: 0.3, stime: "2026-10-30 18:25:00", sensor: "prs" },
        { slevel: 0.4, stime: "2026-10-30 18:25:00", sensor: "ra2" },
      ]),
    );

    const obs = await fetchObservations("tie");

    expect(obs.map((p) => p.sensor)).toEqual(["ra2"]);
  });

  it("rejects when the upstream call fails", async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500 } as Response);
    await expect(fetchObservations("acld")).rejects.toThrow("500");
  });

  it("reads the error entry IOC answers for an unknown code as no observations", async () => {
    mockFetch.mockResolvedValueOnce(mockOk([{ error: "Incorrect code" }]));
    expect(await fetchObservations("nosuch")).toEqual([]);
  });
});

describe("dropSpikes", () => {
  /** 24 hours of a semidiurnal tide with a range of 3.5 m, starting some hours into it. */
  const tide = (stepMinutes: number, { start = 0, range = 3.5 } = {}) =>
    Array.from({ length: (24 * 60) / stepMinutes + 1 }, (_, i) => ({
      time: new Date(Date.UTC(2026, 4, 17, 0, i * stepMinutes)).toISOString(),
      value: (range / 2) * Math.sin((2 * Math.PI * (start + (i * stepMinutes) / 60)) / 12.42),
    }));
  const PHASES = Array.from({ length: 25 }, (_, i) => i / 2);

  it.each([1, 15, 30, 60])(
    "keeps the whole tide of a gauge that reports every %i minutes",
    (step) => {
      for (const start of PHASES) {
        for (const range of [1, 3.5, 6]) {
          const readings = tide(step, { start, range });
          expect(dropSpikes(readings)).toEqual(readings);
        }
      }
    },
  );

  it.each([1, 15, 60])("drops a sentinel from readings every %i minutes", (step) => {
    const readings = tide(step);
    const crest = Math.round((3 * 60) / step);
    const broken = readings.map((p, i) => (i === crest ? { ...p, value: -1 } : p));
    expect(dropSpikes(broken)).toEqual(readings.filter((_, i) => i !== crest));
  });
});

describe("deriveExtrema", () => {
  it("derives a high from a rise-then-fall curve and converts metres to feet", () => {
    const curve = [
      { time: "2026-05-17T18:00:00Z", value: 0.0 },
      { time: "2026-05-17T18:30:00Z", value: 0.3 },
      { time: "2026-05-17T19:00:00Z", value: 0.6 },
      { time: "2026-05-17T19:30:00Z", value: 0.9 },
      { time: "2026-05-17T20:00:00Z", value: 1.0 },
      { time: "2026-05-17T20:30:00Z", value: 0.7 },
      { time: "2026-05-17T21:00:00Z", value: 0.4 },
      { time: "2026-05-17T21:30:00Z", value: 0.1 },
    ];

    const events = deriveExtrema(curve);

    expect(events).toEqual([{ time: "2026-05-17T20:00:00Z", type: "H", valueFt: 3.28 }]);
  });

  it("returns no events for a flat (noise-only) series", () => {
    const flat = Array.from({ length: 8 }, (_, i) => ({
      time: `2026-05-17T${String(18 + i).padStart(2, "0")}:00:00Z`,
      value: 0.5,
    }));
    expect(deriveExtrema(flat)).toEqual([]);
  });
});
