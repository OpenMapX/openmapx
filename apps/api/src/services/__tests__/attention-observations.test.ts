import { describe, expect, it } from "vitest";
import {
  type ObservationStep,
  type StoredObservation,
  stepObservation,
} from "../attention-observations";

const START = Date.parse("2026-12-01T00:00:00.000Z");
const at = (i: number) => new Date(START + i * 60_000);
const minutes = at;

const rule = { raiseAfter: 3, clearAfter: 3 };
const item = {
  key: "service-unhealthy:valhalla",
  severity: "warning",
  source: "operations",
  title: "Service valhalla is unhealthy",
} as const;
const bad = { key: item.key, kind: "bad", rule, item } as const;
const good = { key: item.key, kind: "good", rule } as const;

describe("stepObservation", () => {
  it("raises only after the raise count and re-asserts afterwards", () => {
    let row: StoredObservation | null = null;
    const raised: number[] = [];
    for (let i = 1; i <= 5; i++) {
      const step = stepObservation(row, bad, raised.length > 0, at(i));
      row = step.write as StoredObservation;
      if (step.attention && "raise" in step.attention) raised.push(i);
    }
    expect(raised).toEqual([3, 4, 5]);
    expect(row).toEqual({ key: item.key, badCount: 5, goodCount: 0, since: at(1), data: null });
  });

  it("one good reading in a bad streak restarts the count", () => {
    const two = [bad, bad].reduce<StoredObservation | null>(
      (r, x, i) => stepObservation(r, x, false, at(i)).write as StoredObservation,
      null,
    );
    const reset = stepObservation(two, good, false, at(3)).write as StoredObservation;
    expect(reset).toMatchObject({ badCount: 0, goodCount: 1, since: at(3) });
    const next = stepObservation(reset, bad, false, at(4));
    expect(next.attention).toBeNull();
    expect(next.write).toMatchObject({ badCount: 1, goodCount: 0, since: at(4) });
  });

  it("resolves after the clear count and never by absence", () => {
    const open = { key: item.key, badCount: 4, goodCount: 0, since: at(0), data: null };
    const g1 = stepObservation(open, good, true, at(1));
    const g2 = stepObservation(g1.write as StoredObservation, good, true, at(2));
    expect(g1.attention).toBeNull();
    expect(g2.attention).toBeNull();
    const g3 = stepObservation(g2.write as StoredObservation, good, true, at(3));
    expect(g3.attention).toEqual({ resolve: item.key });
    expect(g3.write).toBe("delete");
  });

  it("waits for a duration rule as well as the count", () => {
    const timed = { ...bad, rule: { raiseAfter: 1, clearAfter: 2, raiseAfterMs: 30 * 60_000 } };
    const first = stepObservation(null, timed, false, minutes(0)).write as StoredObservation;
    expect(stepObservation(first, timed, false, minutes(29)).attention).toBeNull();
    expect(stepObservation(first, timed, false, minutes(30)).attention).toEqual({ raise: item });
  });

  it("re-asserts an open item before the duration has passed", () => {
    const timed = { ...bad, rule: { raiseAfter: 1, clearAfter: 2, raiseAfterMs: 30 * 60_000 } };
    expect(stepObservation(null, timed, true, minutes(0)).attention).toEqual({ raise: item });
  });

  it("escalates from the configured reading", () => {
    const agent = {
      key: "ops-agent-unreachable",
      kind: "bad",
      rule: { raiseAfter: 2, clearAfter: 2, escalate: { afterBad: 5, severity: "critical" } },
      item: {
        ...item,
        key: "ops-agent-unreachable",
        title: "The operations agent does not answer",
      },
    } as const;
    const steps: ObservationStep[] = [];
    for (const i of [1, 2, 3, 4, 5])
      steps.push(
        stepObservation(
          (steps.at(-1)?.write ?? null) as StoredObservation | null,
          agent,
          i > 2,
          at(i),
        ),
      );
    expect(
      steps.map((s) => (s.attention && "raise" in s.attention ? s.attention.raise.severity : null)),
    ).toEqual([null, "warning", "warning", "warning", "critical"]);
  });

  it("creates no row for a healthy subject, deletes a cleared one, keeps one that carries data", () => {
    expect(stepObservation(null, good, false, at(1)).write).toBe("none");
    expect(
      stepObservation(
        { key: item.key, badCount: 0, goodCount: 2, since: at(0), data: null },
        good,
        false,
        at(3),
      ).write,
    ).toBe("delete");
    expect(
      stepObservation(
        { key: item.key, badCount: 0, goodCount: 2, since: at(0), data: { everHealthy: true } },
        good,
        false,
        at(3),
      ).write,
    ).toMatchObject({ goodCount: 3, data: { everHealthy: true } });
  });

  it("writes a good row while the clear count is not reached or the item stays open", () => {
    expect(stepObservation(null, { ...good, data: { everHealthy: true } }, false, at(1))).toEqual({
      write: {
        key: item.key,
        badCount: 0,
        goodCount: 1,
        since: at(1),
        data: { everHealthy: true },
      },
      attention: null,
    });
    const open = { key: item.key, badCount: 3, goodCount: 0, since: at(0), data: null };
    expect(stepObservation(open, good, true, at(1)).write).toEqual({
      key: item.key,
      badCount: 0,
      goodCount: 1,
      since: at(1),
      data: null,
    });
  });

  it("stores data without touching the counts", () => {
    const open = { key: item.key, badCount: 2, goodCount: 0, since: at(0), data: null };
    expect(
      stepObservation(open, { key: item.key, kind: "data", data: { samples: [] } }, true, at(1)),
    ).toEqual({ write: { ...open, data: { samples: [] } }, attention: null });
  });

  it("creates a row for data without a previous one, and none for empty data", () => {
    expect(
      stepObservation(null, { key: item.key, kind: "data", data: { samples: [] } }, false, at(1))
        .write,
    ).toEqual({ key: item.key, badCount: 0, goodCount: 0, since: at(1), data: { samples: [] } });
    expect(
      stepObservation(null, { key: item.key, kind: "data", data: null }, false, at(1)).write,
    ).toBe("none");
  });

  it("continues a reset row as a bad streak that starts now", () => {
    const reset = { key: item.key, badCount: 0, goodCount: 0, since: at(0), data: { x: 1 } };
    const timed = { ...bad, rule: { raiseAfter: 1, clearAfter: 2, raiseAfterMs: 30 * 60_000 } };
    const step = stepObservation(reset, timed, false, minutes(40));
    expect(step.write).toEqual({
      key: item.key,
      badCount: 1,
      goodCount: 0,
      since: minutes(40),
      data: { x: 1 },
    });
    expect(step.attention).toBeNull();
  });

  it("keeps the previous data unless the reading brings its own", () => {
    const previous = { key: item.key, badCount: 1, goodCount: 0, since: at(0), data: { a: 1 } };
    expect(stepObservation(previous, bad, false, at(1)).write).toMatchObject({ data: { a: 1 } });
    expect(stepObservation(previous, { ...bad, data: { b: 2 } }, false, at(1)).write).toMatchObject(
      { data: { b: 2 } },
    );
  });
});
