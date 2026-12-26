import { type GroundMobileSession, routeFingerprint } from "@openmapx/core/navigation";
import { groundSessionFixture } from "../../storage/testing/sessionFixture";
import {
  applyGroundReferences,
  nextReferenceRequestEffects,
  referenceRequestEffects,
} from "./groundReferences";

const PAGE_LANDMARKS = [{ stepIndex: 0, category: "pharmacy" as const }];

function session(extra: Record<string, unknown> = {}): GroundMobileSession {
  const base = groundSessionFixture({ status: "active" });
  return {
    ...base,
    payload: {
      ...base.payload,
      startPackage: { ...base.payload.startPackage, ...extra } as never,
    },
  };
}

const fingerprint = (s: GroundMobileSession) =>
  routeFingerprint(s.payload.startPackage.route.geometry);

describe("referenceRequestEffects", () => {
  it("asks when the package carries nothing", () => {
    const s = session();
    expect(referenceRequestEffects(s)).toEqual([
      { kind: "request-references", requestId: fingerprint(s) },
    ]);
  });

  it("asks for signals when the page handed over only landmarks", () => {
    const s = session({ landmarkReferences: PAGE_LANDMARKS });
    expect(referenceRequestEffects(s)).toHaveLength(1);
  });

  it("asks nothing when the page handed over signals", () => {
    expect(
      referenceRequestEffects(session({ signalsAlong: [], signalSpans: [{ from: 0, to: 1 }] })),
    ).toEqual([]);
  });
});

describe("nextReferenceRequestEffects", () => {
  // One degree of latitude is about 111 km.
  const route = {
    ...groundSessionFixture().payload.startPackage.route,
    geometry: [
      [8, 50],
      [8, 51],
      [8, 52],
    ],
  };
  const at = (alongMeters: number | null, extra: Record<string, unknown> = {}) => {
    const s = session({
      route,
      signalsAlong: [],
      signalSpans: [{ from: 0, to: 111_000 }],
      ...extra,
    });
    s.payload.progress = alongMeters === null ? null : { alongMeters };
    return s;
  };

  it("asks for the next stretch shortly before the known one ends", () => {
    const near = at(106_100);
    expect(nextReferenceRequestEffects(at(105_900), near)).toEqual([
      { kind: "request-references", requestId: fingerprint(near) },
    ]);
    expect(nextReferenceRequestEffects(at(103_900), at(104_100))).toEqual([]);
  });

  it("asks again only after more progress while the answer is missing", () => {
    expect(nextReferenceRequestEffects(at(106_100), at(107_900))).toEqual([]);
    expect(nextReferenceRequestEffects(at(107_900), at(108_100))).toHaveLength(1);
    expect(nextReferenceRequestEffects(at(108_100), at(107_900))).toEqual([]);
    expect(nextReferenceRequestEffects(at(null), at(106_500))).toHaveLength(1);
  });

  it("asks nothing when no stretch is known, the whole route is, or the rider cycles", () => {
    const before = at(105_900);
    expect(nextReferenceRequestEffects(before, at(106_100, { signalSpans: undefined }))).toEqual(
      [],
    );
    expect(
      nextReferenceRequestEffects(before, at(222_000, { signalSpans: [{ from: 0, to: 223_000 }] })),
    ).toEqual([]);
    expect(nextReferenceRequestEffects(before, at(106_100, { mode: "cycling" }))).toEqual([]);
  });
});

describe("applyGroundReferences", () => {
  it("fills only what the package lacks, keeping the page's landmarks", () => {
    const s = session({ landmarkReferences: PAGE_LANDMARKS });
    const mutation = applyGroundReferences(
      s,
      {
        ok: true,
        requestId: fingerprint(s),
        sessionId: s.sessionId,
        routeFingerprint: fingerprint(s),
        signalsAlong: [400],
        signalSpans: [{ from: 0, to: 1_200 }],
        landmarkReferences: [{ stepIndex: 0, category: "fuel" }],
      },
      2_000,
    );
    const next = mutation?.session;
    if (next?.kind !== "ground") throw new Error("no mutation");
    expect(next.payload.startPackage.signalsAlong).toEqual([400]);
    expect(next.payload.startPackage.landmarkReferences).toEqual(PAGE_LANDMARKS);
  });

  const LONG_ROUTE = {
    ...groundSessionFixture().payload.startPackage.route,
    geometry: Array.from({ length: 5 }, (_, i) => [8 + i * 0.01, 50]),
  };

  it("adds a later stretch to what is known", () => {
    const s = session({
      route: LONG_ROUTE,
      signalsAlong: [400],
      signalSpans: [{ from: 0, to: 1_000 }],
      landmarkReferences: PAGE_LANDMARKS,
      capturedLiveSpeedLimits: [50, 50, null, null],
    });
    const next = applyGroundReferences(
      s,
      {
        ok: true,
        requestId: fingerprint(s),
        sessionId: s.sessionId,
        routeFingerprint: fingerprint(s),
        signalsAlong: [1_500],
        signalSpans: [{ from: 1_000, to: 2_000 }],
        speedLimits: { startIndex: 1, byPoint: [null, 70, 80] },
        landmarkReferences: [{ stepIndex: 3, category: "fuel" }],
      },
      2_000,
    )?.session;
    if (next?.kind !== "ground") throw new Error("no mutation");
    expect(next.payload.startPackage).toMatchObject({
      signalsAlong: [400, 1_500],
      signalSpans: [
        { from: 0, to: 1_000 },
        { from: 1_000, to: 2_000 },
      ],
      landmarkReferences: [...PAGE_LANDMARKS, { stepIndex: 3, category: "fuel" }],
      // The last point's 80 is the limit of the road before it.
      capturedLiveSpeedLimits: [50, 50, 70, null],
    });
  });

  it("makes room for a later stretch by dropping what lies behind the driver", () => {
    const next = later({
      signalsAlong: [...Array.from({ length: 1_998 }, (_, i) => i), 9_500, 11_900],
      signalSpans: [
        { from: 0, to: 5_000 },
        { from: 5_000, to: 12_000 },
      ],
      // One short of the package's bound, so the two new ones do not fit.
      landmarkReferences: Array.from({ length: 399 }, (_, stepIndex) => ({
        stepIndex,
        category: "fuel",
      })),
    });

    expect(next.signalsAlong).toEqual([9_500, 11_900, 12_500]);
    expect(next.signalSpans).toEqual([
      { from: 5_000, to: 12_000 },
      { from: 12_000, to: 20_000 },
    ]);
    expect(next.landmarkReferences).toHaveLength(400);
    expect(next.landmarkReferences?.at(-1)?.stepIndex).toBe(1_001);
    expect(next.capturedLiveSpeedLimits?.[2]).toBe(70);
  });

  it("adds speed limits even when the traffic lights ahead leave no room", () => {
    const signalsAlong = Array.from({ length: 2_000 }, (_, i) => 10_000 + i);
    const signalSpans = [{ from: 0, to: 12_000 }];
    const next = later({ signalsAlong, signalSpans });

    expect(next).toMatchObject({ signalsAlong, signalSpans });
    expect(next.capturedLiveSpeedLimits?.[2]).toBe(70);
  });

  /** The package after an answer for 12 to 20 km, with the driver at 10 km. */
  function later(extra: Record<string, unknown>) {
    const s = session({ route: LONG_ROUTE, ...extra });
    s.payload.progress = { alongMeters: 10_000 };
    const next = applyGroundReferences(
      s,
      {
        ok: true,
        requestId: fingerprint(s),
        sessionId: s.sessionId,
        routeFingerprint: fingerprint(s),
        signalsAlong: [12_500],
        signalSpans: [{ from: 12_000, to: 20_000 }],
        speedLimits: { startIndex: 2, byPoint: [70, 70] },
        landmarkReferences: [
          { stepIndex: 1_000, category: "fuel" },
          { stepIndex: 1_001, category: "fuel" },
        ],
      },
      2_000,
    )?.session;
    if (next?.kind !== "ground") throw new Error("no mutation");
    return next.payload.startPackage;
  }

  it("keeps the signals when the same stretch is answered twice", () => {
    const s = session({ signalsAlong: [400], signalSpans: [{ from: 0, to: 1_000 }] });
    const next = applyGroundReferences(
      s,
      {
        ok: true,
        requestId: fingerprint(s),
        sessionId: s.sessionId,
        routeFingerprint: fingerprint(s),
        signalsAlong: [400],
        signalSpans: [{ from: 0, to: 1_000 }],
      },
      2_000,
    )?.session;
    if (next?.kind !== "ground") throw new Error("no mutation");
    expect(next.payload.startPackage.signalsAlong).toEqual([400]);
    expect(next.payload.startPackage.signalSpans).toHaveLength(1);
  });
});
