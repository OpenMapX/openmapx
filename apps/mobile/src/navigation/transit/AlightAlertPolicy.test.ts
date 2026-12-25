import type { TransitMobileSession } from "@openmapx/core/navigation";
import { isOpenMapXNotificationId } from "../../notifications/notificationIds";
import { nth } from "../../testing/nth";
import {
  ALIGHT_LEAD_MS,
  type AlightAlertCopy,
  alertHasChanged,
  CATCH_UP_DELAY_MS,
  computeAlightAlert,
  MIN_LEAD_MS,
} from "./AlightAlertPolicy";
import { transitSessionFixture } from "./testing/transitFixture";

const ARRIVAL_MS = new Date("2026-08-09T08:40:00Z").getTime();
const NOW = ARRIVAL_MS - 20 * 60_000;

const COPY: AlightAlertCopy = {
  title: (stop) => `Get off at ${stop}`,
  body: (stop, basis, platform) => `${stop}${platform ? ` (platform ${platform})` : ""} — ${basis}`,
};

/** A session riding the transit leg, with the capture times a feed would supply. */
function riding(overrides: Partial<TransitMobileSession> = {}): TransitMobileSession {
  const base = transitSessionFixture(overrides);
  const capture = nth(base.payload.startPackage.captures, 0);
  return {
    ...base,
    // The fixture itinerary carries 2026 ISO times, so the session's own clock
    // has to sit around them or every trigger falls past its expiry.
    startedAtMs: NOW - 10 * 60_000,
    updatedAtMs: NOW,
    expiresAtMs: NOW + 12 * 60 * 60_000,
    payload: {
      ...base.payload,
      tickState: { ...base.payload.tickState, phase: "riding", currentLegIndex: 1 },
      startPackage: {
        ...base.payload.startPackage,
        captures: [
          {
            ...capture,
            stops: capture.stops.map((stop, index) => ({
              ...stop,
              scheduledDeparture: new Date(ARRIVAL_MS - (3 - index) * 5 * 60_000).toISOString(),
            })),
          },
        ],
      },
      ...(overrides.payload ?? {}),
    },
  } as TransitMobileSession;
}

const legsOf = (session: TransitMobileSession) =>
  (session.payload.startPackage.itinerary as { legs: Array<Record<string, unknown>> }).legs;

describe("computeAlightAlert", () => {
  /** The minutes before the arrival at which each captured stop is left, first to last but one. */
  function leaving(...minutesBefore: number[]): TransitMobileSession {
    const session = riding();
    const capture = nth(session.payload.startPackage.captures, 0);
    const stop = nth(capture.stops, 0);
    capture.stops = [
      ...minutesBefore.map((minutes, index) => ({
        ...stop,
        stopId: `s${index}`,
        scheduledDeparture: new Date(ARRIVAL_MS - minutes * 60_000).toISOString(),
      })),
      { ...nth(capture.stops, -1), scheduledArrival: new Date(ARRIVAL_MS).toISOString() },
    ];
    return session;
  }

  it("warns from the penultimate captured stop's departure on a short last hop", () => {
    // Once the train leaves that stop, the next one is the rider's.
    const alert = computeAlightAlert(leaving(5, 1), NOW, COPY);

    expect(alert?.basis).toBe("captured");
    expect(alert?.triggerAtMs).toBe(ARRIVAL_MS - 60_000);
  });

  it.each([
    ["a long last hop", [110, 70], 112],
    ["a nonstop ride confirmed before departure", [55], 57],
    ["a nonstop ride confirmed after departure", [55], 54],
  ])("warns shortly before the arrival on %s", (_, minutesBefore, boardedBefore) => {
    const session = leaving(...minutesBefore);
    const boardedMs = ARRIVAL_MS - boardedBefore * 60_000;
    session.payload.tickState.legEnteredAtMs = boardedMs;
    expect(computeAlightAlert(session, boardedMs, COPY)?.triggerAtMs).toBe(
      ARRIVAL_MS - ALIGHT_LEAD_MS,
    );
  });

  it("follows a live arrival at the alighting stop", () => {
    const session = leaving(110, 70);
    nth(nth(session.payload.startPackage.captures, 0).stops, -1).expectedArrival = new Date(
      ARRIVAL_MS + 10 * 60_000,
    ).toISOString();

    expect(computeAlightAlert(session, NOW, COPY)?.triggerAtMs).toBe(
      ARRIVAL_MS + 10 * 60_000 - ALIGHT_LEAD_MS,
    );
  });

  it.each([
    // A refresh renewed the itinerary but could not reach the journey.
    ["a refreshed itinerary", "refreshedAt", 0, 30_000, 8],
    ["an itinerary planned again", "plannedAt", 0, 30_000, 8],
    // Without a refresh token only the stops are renewed.
    ["the captured stops", "refreshedAt", 30_000, 0, -10],
  ])("takes the arrival from %s when that is newer", (_, field, capturedMs, renewedMs, minutes) => {
    const session = leaving(110, 70);
    const { startPackage } = session.payload;
    const capture = nth(startPackage.captures, 0);
    capture.capturedAtMs = NOW + capturedMs;
    nth(capture.stops, -1).expectedArrival = new Date(ARRIVAL_MS - 10 * 60_000).toISOString();
    // No refresh token: a rejected refresh leaves the session without one.
    session.payload.refreshToken = null;
    const itinerary = startPackage.itinerary as { legs: Array<{ endTime: string }> };
    Object.assign(itinerary, { [field]: new Date(NOW + renewedMs).toISOString() });
    nth(itinerary.legs, 1).endTime = new Date(ARRIVAL_MS + 8 * 60_000).toISOString();

    expect(computeAlightAlert(session, NOW, COPY)?.triggerAtMs).toBe(
      ARRIVAL_MS + minutes * 60_000 - ALIGHT_LEAD_MS,
    );
  });

  it("ignores a departure from the stop before that is not before the arrival", () => {
    expect(computeAlightAlert(leaving(5, -4), NOW, COPY)?.triggerAtMs).toBe(
      ARRIVAL_MS - ALIGHT_LEAD_MS,
    );
  });

  describe("when the moment to warn is already over", () => {
    const boardedAt = (ms: number) => {
      const session = leaving(5, 4);
      session.payload.tickState.legEnteredAtMs = ms;
      return session;
    };

    it("warns once, soon after a boarding confirmed that late", () => {
      const tapped = ARRIVAL_MS - 2 * 60_000;
      const due = tapped + CATCH_UP_DELAY_MS;

      expect(computeAlightAlert(boardedAt(tapped), tapped + 500, COPY)?.triggerAtMs).toBe(due);
      expect(computeAlightAlert(boardedAt(tapped), due + 1, COPY)).toBeNull();
    });

    it("stays silent when the stop is as good as reached", () => {
      const tapped = ARRIVAL_MS - 5_000;
      expect(computeAlightAlert(boardedAt(tapped), tapped, COPY)).toBeNull();
    });

    it("brings a pending warning forward when the arrival moves ahead of it", () => {
      const session = leaving(110, 70);
      const first = computeAlightAlert(session, NOW, COPY);
      const early = ARRIVAL_MS - 10 * 60_000;
      nth(nth(session.payload.startPackage.captures, 0).stops, -1).expectedArrival = new Date(
        early,
      ).toISOString();
      const nowMs = early - 60_000;
      const held = { alertId: first?.id ?? "", triggerAtMs: first?.triggerAtMs };

      const moved = computeAlightAlert(session, nowMs, COPY, [held]);
      expect(moved?.triggerAtMs).toBe(nowMs + CATCH_UP_DELAY_MS);

      // The next fix keeps that moment instead of pushing it ahead of itself.
      const next = { alertId: moved?.id ?? "", triggerAtMs: moved?.triggerAtMs };
      expect(computeAlightAlert(session, nowMs + 1_000, COPY, [next])?.triggerAtMs).toBe(
        moved?.triggerAtMs,
      );
      // Too close to the stop for another one.
      expect(computeAlightAlert(session, early - 10_000, COPY, [held])).toBeNull();
      expect(computeAlightAlert(session, early + 1_000, COPY, [held])).toBeNull();
    });
  });

  it("catches up when the stop to warn of changes after its own moment", () => {
    const nowMs = ARRIVAL_MS - 2 * 60_000;
    const elsewhere = leaving(110, 70);
    elsewhere.payload.tickState.currentLegIndex = 0;
    Object.assign(nth(legsOf(elsewhere), 0), {
      mode: "rail",
      route: { shortName: "S1" },
      endTime: new Date(ARRIVAL_MS + 20 * 60_000).toISOString(),
    });
    const later = computeAlightAlert(elsewhere, nowMs, COPY);
    const pending = [{ alertId: later?.id ?? "", triggerAtMs: later?.triggerAtMs }];

    const session = leaving(110, 70);
    const alert = computeAlightAlert(session, nowMs, COPY, pending);
    expect(alert).toMatchObject({ legIndex: 1, triggerAtMs: nowMs + CATCH_UP_DELAY_MS });
    // Even one the platform is about to deliver names the wrong stop.
    const due = [{ alertId: later?.id ?? "", triggerAtMs: nowMs + 1_000 }];
    expect(computeAlightAlert(session, nowMs, COPY, due)).toEqual(alert);
    // One left over from another trip says nothing about this one.
    const foreign = [{ alertId: "omx-alight-00000000000000", triggerAtMs: nowMs + 60_000 }];
    expect(computeAlightAlert(session, nowMs, COPY, foreign)).toBeNull();
  });

  it("repeats a delivered warning only for an arrival that moved on by a whole lead", () => {
    const first = computeAlightAlert(leaving(110, 70), NOW, COPY);
    const delivered = { alertId: first?.id ?? "", triggerAtMs: first?.triggerAtMs };
    const nowMs = ARRIVAL_MS - ALIGHT_LEAD_MS + 10_000;
    const slipped = (ms: number) => {
      const session = leaving(110, 70);
      nth(nth(session.payload.startPackage.captures, 0).stops, -1).expectedArrival = new Date(
        ARRIVAL_MS + ms,
      ).toISOString();
      return computeAlightAlert(session, nowMs, COPY, [], delivered);
    };

    expect(slipped(60_000)).toBeNull();
    expect(slipped(20 * 60_000)?.triggerAtMs).toBe(ARRIVAL_MS + 20 * 60_000 - ALIGHT_LEAD_MS);
  });

  it("prefers a live expected departure over the scheduled one", () => {
    const session = riding();
    const capture = nth(session.payload.startPackage.captures, 0);
    nth(capture.stops, 2).expectedDeparture = new Date(ARRIVAL_MS - 2 * 60_000).toISOString();

    expect(computeAlightAlert(session, NOW, COPY)?.triggerAtMs).toBe(ARRIVAL_MS - 2 * 60_000);
  });

  it("falls back to the plan's arrival when there is no capture", () => {
    const session = riding();
    session.payload.startPackage.captures = [];

    const alert = computeAlightAlert(session, NOW, COPY);

    expect(alert?.basis).toBe("schedule");
    expect(alert?.triggerAtMs).toBe(ARRIVAL_MS - ALIGHT_LEAD_MS);
  });

  it("says in the body which evidence it used", () => {
    // A rider deserves to know whether this is a live time or a timetable guess.
    expect(computeAlightAlert(riding(), NOW, COPY)?.body).toContain("captured");

    const noCapture = riding();
    noCapture.payload.startPackage.captures = [];
    expect(computeAlightAlert(noCapture, NOW, COPY)?.body).toContain("schedule");
  });

  it("names the stop and, when known, the platform", () => {
    const session = riding();
    const legs = (
      session.payload.startPackage.itinerary as { legs: Array<{ to: Record<string, unknown> }> }
    ).legs;
    nth(legs, 1).to.platformCode = "7";

    const alert = computeAlightAlert(session, NOW, COPY);

    expect(alert?.title).toContain("Messe");
    expect(alert?.body).toContain("7");
  });

  it("uses a stable identifier so a live update replaces rather than duplicates", () => {
    const first = computeAlightAlert(riding(), NOW, COPY);

    const shifted = riding();
    nth(nth(shifted.payload.startPackage.captures, 0).stops, 2).expectedDeparture = new Date(
      ARRIVAL_MS - 2 * 60_000,
    ).toISOString();
    const second = computeAlightAlert(shifted, NOW, COPY);

    expect(second?.id).toBe(first?.id);
    expect(second?.triggerAtMs).not.toBe(first?.triggerAtMs);
  });

  it("uses an identifier the reconciler recognises and that names nothing", () => {
    const alert = computeAlightAlert(riding(), NOW, COPY);

    expect(isOpenMapXNotificationId(alert?.id ?? "")).toBe(true);
    expect(alert?.id).not.toContain("Messe");
  });

  it("schedules nothing while walking, where there is no stop to miss", () => {
    expect(computeAlightAlert(transitSessionFixture(), NOW, COPY)).toBeNull();
  });

  it("schedules nothing once the rider has arrived", () => {
    const arrived = riding();
    arrived.payload.tickState.phase = "arrived";

    expect(computeAlightAlert(arrived, NOW, COPY)).toBeNull();
  });

  it.each(["arrived", "stopped", "expired", "error"] as const)(
    "schedules nothing for a %s session",
    (status) => {
      expect(computeAlightAlert(riding({ status }), NOW, COPY)).toBeNull();
    },
  );

  it("schedules nothing for a cancelled leg", () => {
    const session = riding();
    const legs = (
      session.payload.startPackage.itinerary as { legs: Array<Record<string, unknown>> }
    ).legs;
    nth(legs, 1).cancelled = true;

    expect(computeAlightAlert(session, NOW, COPY)).toBeNull();
  });

  it("schedules nothing the rider turned off", () => {
    const off = riding();
    off.payload.startPackage.settings.alightAlertsEnabled = false;

    expect(computeAlightAlert(off, NOW, COPY)).toBeNull();
  });

  it("schedules nothing for a moment that has effectively passed", () => {
    // Firing immediately would say nothing the spoken cue has not already said.
    const late = ARRIVAL_MS - ALIGHT_LEAD_MS - MIN_LEAD_MS + 1;

    expect(computeAlightAlert(riding(), late, COPY)).toBeNull();
  });

  it("schedules nothing beyond the session's own lifetime", () => {
    const shortLived = riding();
    shortLived.expiresAtMs = ARRIVAL_MS - 10 * 60_000;

    expect(computeAlightAlert(shortLived, NOW, COPY)).toBeNull();
  });

  it("schedules nothing without a stop name to announce", () => {
    const nameless = riding();
    const legs = (
      nameless.payload.startPackage.itinerary as { legs: Array<{ to: { name?: string } }> }
    ).legs;
    nth(legs, 1).to.name = undefined;

    expect(computeAlightAlert(nameless, NOW, COPY)).toBeNull();
  });

  it("schedules nothing when no time can be established at all", () => {
    const timeless = riding();
    timeless.payload.startPackage.captures = [];
    const legs = (
      timeless.payload.startPackage.itinerary as { legs: Array<Record<string, unknown>> }
    ).legs;
    Object.assign(nth(legs, 1), { endTime: undefined, scheduledEndTime: undefined });

    expect(computeAlightAlert(timeless, NOW, COPY)).toBeNull();
  });
});

describe("alertHasChanged", () => {
  const alert = () => computeAlightAlert(riding(), NOW, COPY);

  it("is unchanged for the same identifier and time", () => {
    const next = alert();

    expect(
      alertHasChanged({ alertId: next?.id ?? "", triggerAtMs: next?.triggerAtMs ?? 0 }, next),
    ).toBe(false);
  });

  it("keeps the held time through a shift too small to matter", () => {
    // Cancelling and re-adding an OS request once a second is churn every
    // platform treats as abuse.
    const next = alert();
    const held = {
      alertId: next?.id ?? "",
      triggerAtMs: (next?.triggerAtMs ?? 0) + MIN_LEAD_MS - 1,
    };

    expect(alertHasChanged(held, computeAlightAlert(riding(), NOW, COPY, [held]))).toBe(false);
  });

  it("reschedules for a meaningful shift", () => {
    const next = alert();

    expect(
      alertHasChanged(
        { alertId: next?.id ?? "", triggerAtMs: (next?.triggerAtMs ?? 0) - 120_000 },
        next,
      ),
    ).toBe(true);
  });

  it("reschedules when the leg changed", () => {
    const next = alert();

    expect(alertHasChanged({ alertId: "other", triggerAtMs: next?.triggerAtMs ?? 0 }, next)).toBe(
      true,
    );
  });

  it("cancels when there is no longer anything to schedule", () => {
    expect(alertHasChanged({ alertId: "a1", triggerAtMs: 1 }, null)).toBe(true);
  });

  it("schedules when nothing was held before", () => {
    expect(alertHasChanged(undefined, alert())).toBe(true);
  });

  it("does nothing when there was and is nothing", () => {
    expect(alertHasChanged(undefined, null)).toBe(false);
  });
});
