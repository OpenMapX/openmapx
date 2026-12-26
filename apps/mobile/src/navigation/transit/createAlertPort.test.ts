import type { TransitMobileSession } from "@openmapx/core/navigation";
import * as Notifications from "expo-notifications";
import { ExpoNotificationScheduler } from "../../notifications/ExpoNotificationScheduler";
import { notificationIdFor } from "../../notifications/notificationIds";
import { migrateSessionSchema } from "../../storage/migrations";
import { SessionRepository } from "../../storage/SessionRepository";
import { openTestDatabase } from "../../storage/testing/nodeSqliteDatabase";
import { groundSessionFixture } from "../../storage/testing/sessionFixture";
import { nth } from "../../testing/nth";
import { createPublishPort } from "../snapshots/createPublishPort";
import { createFakePhone, startForegroundHarness } from "../testing/foregroundHarness";
import { ALIGHT_LEAD_MS, CATCH_UP_DELAY_MS } from "./AlightAlertPolicy";
import { createAlertPort } from "./createAlertPort";
import { transitSessionFixture } from "./testing/transitFixture";

const ARRIVAL_MS = new Date("2026-08-09T08:40:00Z").getTime();
const NOW = ARRIVAL_MS - 20 * 60_000;

function riding(): TransitMobileSession {
  const base = transitSessionFixture();
  const capture = nth(base.payload.startPackage.captures, 0);
  return {
    ...base,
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
    },
  } as TransitMobileSession;
}

jest.mock("expo-notifications", () => ({
  SchedulableTriggerInputTypes: { DATE: "date" },
  scheduleNotificationAsync: jest.fn(),
  getAllScheduledNotificationsAsync: jest.fn(),
  cancelScheduledNotificationAsync: jest.fn(),
  setNotificationHandler: jest.fn(),
}));

const schedule = jest.mocked(Notifications.scheduleNotificationAsync);
const cancel = jest.mocked(Notifications.cancelScheduledNotificationAsync);
const pending = jest.mocked(Notifications.getAllScheduledNotificationsAsync);

const databases: ReturnType<typeof openTestDatabase>[] = [];
afterEach(async () => {
  for (const db of databases.splice(0)) await db.closeAsync();
});

async function harness() {
  const database = openTestDatabase();
  databases.push(database);
  await migrateSessionSchema(database, 1_000);
  const repository = new SessionRepository(database, "https://openmapx.com");
  const held = new Map<string, Notifications.NotificationRequestInput>();
  const clock = { value: NOW };
  const now = () => clock.value;
  const grant = { available: true, running: true };
  const snapshots: unknown[] = [];
  const publish = createPublishPort({
    repository,
    now,
    send: (_, payload) => {
      snapshots.push(payload.snapshot);
      return true;
    },
  });
  const snapshot = async (immediate = true) => {
    await publish.port.snapshot(immediate);
    return snapshots.at(-1);
  };

  // Only Expo is fake. Re-reading the platform's request after a restart is
  // essential: iOS exports a relative trigger, losing the original Date.
  schedule.mockReset().mockImplementation(async (request) => {
    const id = request.identifier ?? "anonymous";
    held.set(id, request);
    return id;
  });
  pending.mockImplementation(
    async () =>
      Array.from(held.values(), ({ identifier, content }) => ({
        identifier,
        content,
        trigger: { type: "timeInterval", repeats: false, seconds: 900 },
      })) as Notifications.NotificationRequest[],
  );
  cancel.mockImplementation(async (id) => {
    held.delete(id);
  });
  const create = (owner = repository) =>
    createAlertPort({
      repository: owner,
      scheduler: new ExpoNotificationScheduler(now),
      now,
      isAvailable: () => grant.available,
      canSchedule: () => grant.running,
    });
  const port = create();
  const reconcile = () => port.reconcile("session-t1");
  const rows = () => repository.listScheduledAlerts("session-t1");
  const update = async (mutate: (session: TransitMobileSession) => void) => {
    const session = structuredClone(await repository.loadActive(now()));
    if (session?.kind !== "transit") throw new Error("expected transit session");
    mutate(session);
    const result = await repository.compareAndSwap(session.sessionId, session.revision, () => ({
      session: { ...session, revision: session.revision + 1 },
    }));
    expect(result.ok).toBe(true);
  };
  const shift = (at: number) =>
    update((session) => {
      const { captures, itinerary } = session.payload.startPackage;
      const { legs } = itinerary as { legs: Array<{ endTime: string }> };
      nth(nth(captures, 0).stops, 2).expectedDeparture = new Date(at).toISOString();
      nth(legs, 1).endTime = new Date(at + ALIGHT_LEAD_MS).toISOString();
    });
  return {
    database,
    repository,
    port,
    held,
    create,
    reconcile,
    rows,
    shift,
    grant,
    clock,
    update,
    snapshot,
  };
}

describe("alighting alerts through the Expo scheduler", () => {
  it("hides another server's alarm and leaves it armed until its owner ends guidance", async () => {
    const c = await harness();
    const other = new SessionRepository(c.database, "https://other.example");
    await c.repository.createPreparing(riding());
    await c.reconcile();
    const row = nth(await c.rows(), 0);
    expect(await other.listScheduledAlerts("session-t1")).toEqual([]);
    await other.invalidateScheduledAlerts("session-t1");
    await c.create(other).cancelSession("session-t1");
    await c.create(other).clear();
    expect(c.held.has(row.alertId)).toBe(true);
    expect(await c.rows()).toEqual([row]);
    await c.repository.terminate("session-t1", "stopped", NOW);
    await c.port.cancelSession("session-t1");
    expect(c.held.size).toBe(0);
    expect(await c.rows()).toEqual([]);
  });

  it("repairs a late cancellation after another runtime re-enabled the alarm", async () => {
    const c = await harness();
    await c.repository.createPreparing(riding());
    await c.reconcile();
    const row = nth(await c.rows(), 0);
    const enable = (enabled: boolean) =>
      c.update((s) => {
        s.payload.startPackage.settings.alightAlertsEnabled = enabled;
      });
    await enable(false);
    cancel.mockImplementationOnce(async (id) => {
      await enable(true);
      await c.create().reconcile("session-t1");
      c.held.delete(id);
    });
    await c.reconcile();
    expect(c.held.has(row.alertId)).toBe(true);
    expect(await c.rows()).toEqual([row]);
  });

  it("converges when an intervening live update also races the repair", async () => {
    const c = await harness();
    await c.repository.createPreparing(riding());
    const latest = ARRIVAL_MS + 300_000;
    const race =
      (at: number): Parameters<typeof schedule.mockImplementationOnce>[0] =>
      async (request) => {
        await c.shift(at);
        await c.create().reconcile("session-t1");
        const id = request.identifier ?? "anonymous";
        c.held.set(id, request);
        return id;
      };
    schedule
      .mockImplementationOnce(race(ARRIVAL_MS + 120_000))
      .mockImplementationOnce(async (request) => {
        const id = request.identifier ?? "anonymous";
        c.held.set(id, request);
        return id;
      })
      .mockImplementationOnce(race(latest));
    await c.reconcile();
    const row = nth(await c.rows(), 0);
    expect(row.triggerAtMs).toBe(latest);
    expect(c.held.get(row.alertId)?.trigger).toMatchObject({ date: new Date(latest) });
  });

  it("withdraws a late schedule if recovery suspended without a revision change", async () => {
    const c = await harness();
    await c.repository.createPreparing(riding());
    schedule.mockImplementationOnce(async (request) => {
      c.grant.running = false;
      const id = request.identifier ?? "anonymous";
      c.held.set(id, request);
      return id;
    });
    await c.reconcile();
    expect(c.held.size).toBe(0);
    expect(await c.rows()).toEqual([]);
  });

  it("withdraws availability if updates prevent confirmation, then recovers", async () => {
    const c = await harness();
    await c.repository.createPreparing(riding());
    await c.reconcile();
    const before = nth(await c.rows(), 0);
    c.held.clear();
    schedule.mockImplementation(async (request) => {
      await c.update(() => {});
      return request.identifier ?? "anonymous";
    });
    await expect(c.reconcile()).rejects.toThrow("ownership changed");
    expect(await c.rows()).toEqual([]);
    schedule.mockImplementation(async (request) => {
      const id = request.identifier ?? "anonymous";
      c.held.set(id, request);
      return id;
    });
    await c.reconcile();
    expect(await c.rows()).toEqual([before]);
  });

  it("removes a delayed platform write when another runtime stopped the trip", async () => {
    const c = await harness();
    await c.repository.createPreparing(riding());
    schedule.mockImplementationOnce(async (request) => {
      await c.repository.terminate("session-t1", "stopped", NOW);
      await c.create().cancelSession("session-t1");
      const id = request.identifier ?? "anonymous";
      c.held.set(id, request);
      return id;
    });
    await c.reconcile();
    expect(c.held.size).toBe(0);
    expect(await c.rows()).toEqual([]);
  });

  it("repairs a late write after a newer revision has already set the alarm", async () => {
    const c = await harness();
    await c.repository.createPreparing(riding());
    const delayed = ARRIVAL_MS + 180_000;
    schedule.mockImplementationOnce(async (request) => {
      await c.shift(delayed);
      await c.create().reconcile("session-t1");
      const id = request.identifier ?? "anonymous";
      c.held.set(id, request);
      return id;
    });
    await c.reconcile();
    const row = nth(await c.rows(), 0);
    expect(row.triggerAtMs).toBe(delayed);
    expect(c.held.get(row.alertId)?.trigger).toMatchObject({ date: new Date(delayed) });
  });

  it("does not cancel the successor's alarm after a delayed native write", async () => {
    const c = await harness();
    await c.repository.createPreparing(riding());
    schedule.mockImplementationOnce(async (request) => {
      await c.repository.terminate("session-t1", "stopped", NOW);
      await c.repository.createPreparing({ ...riding(), sessionId: "session-t2" });
      await c.create().reconcile("session-t2");
      const id = request.identifier ?? "anonymous";
      c.held.set(id, request);
      return id;
    });
    await c.reconcile();
    expect(await c.rows()).toEqual([]);
    const current = nth(await c.repository.listScheduledAlerts("session-t2"), 0);
    expect([...c.held.keys()]).toEqual([current.alertId]);
  });

  it("replaces a delayed stop under the same ID and publishes only acknowledged availability", async () => {
    const context = await harness();
    await context.repository.createPreparing(riding());
    expect(await context.snapshot()).toMatchObject({ alightAlertAvailability: "unavailable" });
    await context.reconcile();
    const before = nth(await context.rows(), 0);
    await context.shift(before.triggerAtMs + 4_999);
    await context.reconcile();
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(await context.rows()).toEqual([before]);

    const delayed = before.triggerAtMs + 120_000;
    await context.shift(delayed);
    await context.reconcile();
    await context.create().reconcile("session-t1");
    expect(schedule).toHaveBeenCalledTimes(2);
    expect(cancel).not.toHaveBeenCalled();
    expect(context.held.size).toBe(1);
    expect(context.held.get(before.alertId)?.trigger).toMatchObject({ date: new Date(delayed) });
    expect(await context.rows()).toEqual([{ ...before, triggerAtMs: delayed }]);
    expect(await context.snapshot()).toMatchObject({ alightAlertAvailability: "scheduled" });
  });

  it("retries after a failed replacement and a restart without reporting a false success", async () => {
    const context = await harness();
    await context.repository.createPreparing(riding());
    await context.reconcile();
    const before = nth(await context.rows(), 0);
    const delayed = before.triggerAtMs + 5_000;
    await context.shift(delayed);
    schedule.mockRejectedValueOnce(new Error("unavailable"));
    await expect(context.reconcile()).rejects.toThrow("unavailable");
    expect(await context.rows()).toEqual([]);
    expect(await context.snapshot()).toMatchObject({ alightAlertAvailability: "unavailable" });

    await context.create().reconcile("session-t1");
    expect(context.held.get(before.alertId)?.trigger).toMatchObject({ date: new Date(delayed) });
    expect(await context.snapshot(false)).toMatchObject({ alightAlertAvailability: "scheduled" });
  });

  it("repairs lost or unrecognised platform requests and a missing acknowledgement", async () => {
    const context = await harness();
    await context.repository.createPreparing(riding());
    await context.reconcile();
    const first = nth(await context.rows(), 0);
    context.held.clear();
    await context.reconcile();
    expect(schedule).toHaveBeenCalledTimes(2);
    context.held.set(first.alertId, { identifier: first.alertId, content: {}, trigger: null });
    await context.reconcile();
    expect(schedule).toHaveBeenCalledTimes(3);
    await context.repository.replaceScheduledAlerts(riding(), [], NOW);
    await context.create().reconcile("session-t1");
    expect(schedule).toHaveBeenCalledTimes(3);
    expect(await context.rows()).toEqual([first]);
  });

  it("keeps an armed alert in the final five seconds and catches up on one the platform lost", async () => {
    const context = await harness();
    await context.repository.createPreparing(riding());
    await context.reconcile();
    const before = nth(await context.rows(), 0);
    context.clock.value = before.triggerAtMs - 1_000;
    await context.reconcile();
    expect(context.held.has(before.alertId)).toBe(true);
    context.held.clear();
    await context.reconcile();
    const triggerAtMs = context.clock.value + CATCH_UP_DELAY_MS;
    expect(schedule).toHaveBeenCalledTimes(2);
    expect(await context.rows()).toEqual([{ ...before, triggerAtMs }]);
  });

  it("reminds once of a ride that was cancelled before the reminder and runs after all", async () => {
    const context = await harness();
    await context.repository.createPreparing(riding());
    await context.reconcile();
    const first = nth(await context.rows(), 0);
    const cancelRide = (cancelled: boolean) =>
      context.update((session) => {
        const { legs } = session.payload.startPackage.itinerary as {
          legs: Array<{ cancelled?: boolean }>;
        };
        nth(legs, 1).cancelled = cancelled;
      });
    await cancelRide(true);
    await context.reconcile();
    expect(context.held.size).toBe(0);

    context.clock.value = first.triggerAtMs + 30_000;
    await cancelRide(false);
    await context.reconcile();
    const triggerAtMs = context.clock.value + CATCH_UP_DELAY_MS;
    expect(context.held.get(first.alertId)?.trigger).toMatchObject({ date: new Date(triggerAtMs) });

    context.held.clear();
    context.clock.value = triggerAtMs + 1_000;
    await context.reconcile();
    await cancelRide(true);
    await context.reconcile();
    await cancelRide(false);
    await context.reconcile();
    expect(schedule).toHaveBeenCalledTimes(2);
  });

  it("remembers a delivered alert when the platform's list cannot be read", async () => {
    const context = await harness();
    await context.repository.createPreparing(riding());
    await context.reconcile();
    const first = nth(await context.rows(), 0);
    context.held.clear();
    context.clock.value = first.triggerAtMs + 5_000;
    pending.mockRejectedValueOnce(new Error("unavailable"));
    await expect(context.reconcile()).rejects.toThrow("unavailable");
    expect(await context.rows()).toEqual([first]);

    await context.shift(first.triggerAtMs + 60_000);
    await context.create().reconcile("session-t1");
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it("waits for the held trigger even after an earlier estimate and allows inexact delivery", async () => {
    const context = await harness();
    await context.repository.createPreparing(riding());
    await context.reconcile();
    const before = nth(await context.rows(), 0);
    await context.shift(before.triggerAtMs - 4_000);
    for (const offset of [-3_000, 0, 10_000, 120_000]) {
      context.clock.value = before.triggerAtMs + offset;
      await context.reconcile();
      expect(context.held.has(before.alertId)).toBe(true);
    }
    context.clock.value = ARRIVAL_MS;
    await context.reconcile();
    expect(context.held.has(before.alertId)).toBe(false);
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it("moves a held alarm that an earlier arrival leaves behind, by however little", async () => {
    const context = await harness();
    await context.repository.createPreparing(riding());
    await context.reconcile();
    const first = nth(await context.rows(), 0);
    expect(first.triggerAtMs).toBe(ARRIVAL_MS - ALIGHT_LEAD_MS);
    context.clock.value = first.triggerAtMs - 18_000;
    await context.update((session) => {
      const { legs } = session.payload.startPackage.itinerary as {
        legs: Array<{ endTime: string }>;
      };
      nth(legs, 1).endTime = new Date(first.triggerAtMs - 2_000).toISOString();
      nth(session.payload.startPackage.captures, 0).stops = [];
    });
    await context.reconcile();

    const triggerAtMs = context.clock.value + CATCH_UP_DELAY_MS;
    expect(context.held.get(first.alertId)?.trigger).toMatchObject({ date: new Date(triggerAtMs) });
    expect(await context.rows()).toEqual([{ ...first, triggerAtMs }]);
    expect(await context.snapshot()).toMatchObject({ alightAlertAvailability: "scheduled" });
  });

  it("does not repeat a delivered alert with every small change of the arrival", async () => {
    const context = await harness();
    await context.repository.createPreparing(riding());
    await context.reconcile();
    const first = nth(await context.rows(), 0);
    // The platform drops a request once it has shown it.
    context.held.clear();
    context.clock.value = first.triggerAtMs + 5_000;
    for (const slip of [30_000, 60_000, 90_000]) {
      await context.shift(first.triggerAtMs + slip);
      await context.reconcile();
    }
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(await context.snapshot()).toMatchObject({ alightAlertAvailability: "unavailable" });

    const delayed = first.triggerAtMs + 20 * 60_000;
    await context.shift(delayed);
    await context.reconcile();
    expect(context.held.get(first.alertId)?.trigger).toMatchObject({ date: new Date(delayed) });
    await context.port.cancelSession("session-t1");
    expect(await context.rows()).toEqual([]);
  });

  it("updates platform text without drifting a retained trigger or replacing it during delivery", async () => {
    const context = await harness();
    await context.repository.createPreparing(riding());
    await context.reconcile();
    const first = nth(await context.rows(), 0);
    const platform = (code: string) =>
      context.update((session) => {
        const { legs } = session.payload.startPackage.itinerary as {
          legs: Array<{ to: { platformCode: string } }>;
        };
        nth(legs, 1).to.platformCode = code;
      });
    await platform("4");
    await context.reconcile();
    expect(context.held.get(first.alertId)?.content.body).toContain("Platform 4.");
    await context.shift(first.triggerAtMs + 3_000);
    await platform("7");
    await context.reconcile();
    await context.reconcile();
    expect(context.held.get(first.alertId)?.content.body).toContain("Platform 7.");
    expect(context.held.get(first.alertId)?.trigger).toMatchObject({
      date: new Date(first.triggerAtMs),
    });
    expect(await context.rows()).toEqual([first]);
    context.clock.value = first.triggerAtMs + 1_000;
    await platform("8");
    await context.reconcile();
    expect(context.held.has(first.alertId)).toBe(true);
    expect(schedule).toHaveBeenCalledTimes(3);
  });

  it("refuses to submit an expired trigger at the native boundary", async () => {
    const scheduler = new ExpoNotificationScheduler(() => NOW);
    await expect(
      scheduler.schedule({
        id: notificationIdFor("trip", "alight", "ride"),
        title: "Stop",
        body: "Soon",
        category: "alight",
        triggerAtMs: NOW,
      }),
    ).rejects.toThrow();
    expect(schedule).not.toHaveBeenCalled();
  });

  it("protects a successor that starts while pending requests are being read", async () => {
    const context = await harness();
    const id = notificationIdFor("next", "alight", "ride");
    pending.mockImplementationOnce(async () => {
      await context.repository.createPreparing({ ...riding(), sessionId: "next" });
      return [
        {
          identifier: id,
          content: {
            title: "Stop",
            subtitle: null,
            body: "Soon",
            categoryIdentifier: null,
            threadIdentifier: null,
            sound: null,
          },
          trigger: null,
        },
      ];
    });
    await context.port.cancelSession("session-t1");
    expect(cancel).not.toHaveBeenCalled();
  });

  it("cleans up owned requests after termination even though the transaction already deleted their rows", async () => {
    const context = await harness();
    await context.repository.createPreparing(riding());
    await context.reconcile();
    const before = nth(await context.rows(), 0);
    context.held.set("other", { identifier: "other", content: {}, trigger: null });
    const transfer = notificationIdFor("other-session", "transfer", "unused");
    context.held.set(transfer, { identifier: transfer, content: {}, trigger: null });
    await context.repository.terminate("session-t1", "stopped", NOW);
    await context.port.cancelSession("session-t1");
    await context.port.cancelSession("session-t1");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(before.alertId);
    expect([...context.held.keys()]).toEqual(["other", transfer]);
    expect(await context.rows()).toEqual([]);
  });

  it("preserves another session's alert and reconciles stale owned requests on recovery", async () => {
    const context = await harness();
    await context.repository.createPreparing(riding());
    await context.reconcile();
    const first = nth(await context.rows(), 0);
    const stale = notificationIdFor("old", "alight", "unused");
    context.held.set(stale, { identifier: stale, content: {}, trigger: null });
    await context.port.cancelSession("old");
    await context.port.reconcile("old");
    expect(context.held.has(first.alertId)).toBe(true);
    await context.create().reconcile("session-t1");
    expect([...context.held.keys()]).toEqual([first.alertId]);
  });

  it("cancels the alert when the grant is lost or the rider arrives", async () => {
    const context = await harness();
    await context.repository.createPreparing(riding());
    context.grant.available = false;
    await context.reconcile();
    expect(schedule).not.toHaveBeenCalled();
    context.grant.available = true;
    await context.reconcile();
    expect(context.held.size).toBe(1);
    context.grant.available = false;
    await context.reconcile();
    expect(context.held.size).toBe(0);
    expect(await context.rows()).toEqual([]);
    context.grant.available = true;
    await context.reconcile();
    await context.update((session) => {
      session.payload.tickState.phase = "arrived";
    });
    await context.reconcile();
    expect(context.held.size).toBe(0);
    expect(await context.rows()).toEqual([]);
  });

  it("does not claim success after a platform read failure and repairs on the next fix", async () => {
    const context = await harness();
    await context.repository.createPreparing(riding());
    await context.reconcile();
    pending.mockRejectedValueOnce(new Error("unavailable"));
    await expect(context.reconcile()).rejects.toThrow("unavailable");
    expect(await context.snapshot()).toMatchObject({ alightAlertAvailability: "unavailable" });
    await context.reconcile();
    expect(await context.snapshot(false)).toMatchObject({ alightAlertAvailability: "scheduled" });
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it("does not forget an active session's alert while cancellation is still in flight", async () => {
    const context = await harness();
    await context.repository.createPreparing(riding());
    await context.reconcile();
    const recorded = await context.rows();
    let resolve!: () => void;
    let entered!: () => void;
    const barrier = new Promise<void>((done) => {
      resolve = done;
    });
    const started = new Promise<void>((done) => {
      entered = done;
    });
    cancel.mockImplementationOnce(async (id) => {
      entered();
      await barrier;
      context.held.delete(id);
    });
    const cancelling = context.port.cancelSession("session-t1");
    try {
      await started;
      expect(await context.rows()).toEqual(recorded);
    } finally {
      resolve();
      await cancelling;
    }
    expect(await context.rows()).toEqual([]);
    expect(context.held.size).toBe(0);
  });

  it("ignores a ground session or a stale reconciliation", async () => {
    const context = await harness();
    await context.repository.createPreparing(groundSessionFixture({ status: "active" }));
    await context.port.reconcile("session-1");
    await context.reconcile();
    expect(pending).not.toHaveBeenCalled();
  });
});

it("recovers a lost platform request and reports the confirmed state through the shell", async () => {
  const phone = createFakePhone();
  phone.clock.advance(NOW - phone.clock.now());
  let shell = await startForegroundHarness({ phone });
  try {
    const repository = new SessionRepository(phone.storage.file, "https://openmapx.com");
    const session = riding();
    session.payload.refresh = {
      status: "in-flight",
      generation: 1,
      requestId: "refresh",
      attempts: 1,
    };
    await repository.createPreparing(session);
    phone.location.running = true;
    await shell.navigation.recovery.reconcile("active");
    expect(phone.notifications.scheduled.size).toBe(1);
    expect(await shell.command("snapshot.request")).toMatchObject({
      payload: { snapshot: { alightAlertAvailability: "scheduled" } },
    });

    const first = nth([...phone.notifications.scheduled.values()], 0);
    const delayed = first.triggerAtMs + 120_000;
    const journey = nth(session.payload.startPackage.captures, 0).stops.map((stop) =>
      stop.stopId === "stop-c"
        ? { ...stop, expectedDeparture: new Date(delayed).toISOString() }
        : stop,
    );
    await shell.navigation.coordinator.applyTransitRefresh({
      ok: true,
      sessionId: session.sessionId,
      requestId: "refresh",
      generation: 1,
      itinerary: session.payload.startPackage.itinerary,
      journeys: { "trip-1": journey },
    });
    expect(phone.notifications.scheduled.size).toBe(1);
    expect(phone.notifications.scheduled.get(first.id)?.triggerAtMs).toBe(delayed);
    expect(shell.sent.at(-1)).toMatchObject({
      type: "snapshot.update",
      payload: { snapshot: { alightAlertAvailability: "scheduled" } },
    });
    phone.notifications.scheduled.clear();
    shell = await shell.relaunch();
    await shell.navigation.recovery.reconcile("active");
    expect(phone.notifications.scheduled.get(first.id)?.triggerAtMs).toBe(delayed);
    expect(await shell.command("settings.update", { alightAlertsEnabled: false })).toMatchObject({
      payload: { snapshot: { alightAlertAvailability: "disabled" } },
    });
    expect(phone.notifications.scheduled.size).toBe(0);
    expect(await shell.command("settings.update", { alightAlertsEnabled: true })).toMatchObject({
      payload: { snapshot: { alightAlertAvailability: "scheduled" } },
    });
    phone.notifications.granted = false;
    await shell.navigation.recovery.reconcile("active");
    expect(phone.notifications.scheduled.size).toBe(0);
    expect(await shell.command("snapshot.request")).toMatchObject({
      payload: { snapshot: { alightAlertAvailability: "unavailable" } },
    });
    expect(phone.location.running).toBe(true);
  } finally {
    await shell.shutdown();
  }
});

it("starts transit guidance without a notification grant and reports no backup", async () => {
  const phone = createFakePhone();
  phone.clock.advance(NOW - phone.clock.now());
  phone.notifications.granted = false;
  phone.notifications.canAskAgain = false;
  const shell = await startForegroundHarness({ phone });
  try {
    await shell.start(riding().payload.startPackage);
    expect(phone.location.running).toBe(true);
    expect(phone.notifications.scheduled.size).toBe(0);
    expect(await shell.command("snapshot.request")).toMatchObject({
      payload: { snapshot: { alightAlertAvailability: "unavailable" } },
    });
  } finally {
    await shell.shutdown();
  }
});

async function shellWithAlert(mode: TransitMobileSession["permissionMode"] = "background") {
  const phone = createFakePhone();
  phone.clock.advance(NOW - phone.clock.now());
  const shell = await startForegroundHarness({ phone });
  const repository = new SessionRepository(phone.storage.file, "https://openmapx.com");
  const session = { ...riding(), permissionMode: mode };
  await repository.createPreparing(session);
  phone.location.running = true;
  await shell.navigation.recovery.reconcile("active");
  expect(phone.notifications.scheduled.size).toBe(1);
  return { shell, phone, session, repository };
}

it("clears a persisted arrival's alarm after a crash, retries on a batch and preserves undo", async () => {
  const { shell: initial, phone, repository, session } = await shellWithAlert();
  await repository.compareAndSwap(session.sessionId, session.revision, () => ({
    session: {
      ...session,
      status: "arrived",
      revision: session.revision + 1,
      payload: {
        ...session.payload,
        tickState: {
          ...session.payload.tickState,
          phase: "arrived",
          lastAction: {
            type: "alight",
            legIndex: 1,
            atMs: NOW,
            previous: {
              currentLegIndex: 1,
              phase: "riding",
              currentWalkStepIndex: 0,
              stopCursor: 1,
              alongMeters: 0,
            },
          },
        },
      },
    },
  }));
  const shell = await initial.relaunch();
  try {
    const cancelOnce = jest
      .spyOn(phone.notifications, "cancel")
      .mockRejectedValueOnce(new Error("busy"));
    await shell.navigation.recovery.reconcile("active");
    expect(cancelOnce).toHaveBeenCalled();
    await shell.navigation.coordinator.handleLocationBatch({ locations: [] });
    expect(phone.notifications.scheduled.size).toBe(0);
    expect(phone.location.running).toBe(true);
    expect((await shell.session())?.status).toBe("arrived");
    await shell.command(
      "transit.action",
      {
        type: "undo",
        legIndex: 1,
        expectedPhase: "arrived",
        actionId: "undo-1",
        itineraryFingerprint: session.payload.startPackage.itineraryFingerprint,
      },
      { sessionId: session.sessionId },
    );
    expect((await shell.session())?.status).toBe("active");
    expect(phone.notifications.scheduled.size).toBe(1);
  } finally {
    await shell.shutdown();
  }
});

it.each(["stop-1", "stop-2"])(
  "retries failed alert cancellation on a repeated stop (%s), preserving successors",
  async (messageId) => {
    const { shell, phone, session, repository } = await shellWithAlert();
    try {
      const cancel = jest.spyOn(phone.notifications, "cancel").mockRejectedValue(new Error("busy"));
      const stop = (id: string) =>
        shell.command("session.stop", {}, { sessionId: session.sessionId, messageId: id });
      expect((await stop("stop-1"))?.type).toBe("session.stopped");
      expect(phone.notifications.scheduled.size).toBe(1);
      expect(cancel).toHaveBeenCalledTimes(2);
      cancel.mockRestore();
      await stop(messageId);
      expect(phone.notifications.scheduled.size).toBe(0);
      expect(shell.sessionEnds).toHaveLength(1);
      await repository.createPreparing({ ...riding(), sessionId: "successor" });
      phone.location.running = true;
      await shell.navigation.recovery.reconcile("active");
      expect(phone.notifications.scheduled.size).toBe(1);
      await stop("stop-1");
      expect(phone.notifications.scheduled.size).toBe(1);
      expect(phone.location.running).toBe(true);
    } finally {
      await shell.shutdown();
    }
  },
);

it.each(["foreground-only", "background"] as const)(
  "checks pending alerts during %s suspension without restarting guidance",
  async (mode) => {
    const { shell, phone } = await shellWithAlert(mode);
    try {
      const reconcile = () =>
        shell.navigation.recovery.reconcile(mode === "foreground-only" ? "background" : "active");
      if (mode === "background") phone.location.running = false;
      await reconcile();
      expect(phone.notifications.scheduled.size).toBe(1);
      expect(phone.location.running).toBe(false);
      const request = nth([...phone.notifications.scheduled.values()], 0);
      phone.notifications.scheduled.clear();
      await reconcile();
      expect(await shell.command("snapshot.request")).toMatchObject({
        payload: { snapshot: { alightAlertAvailability: "unavailable" } },
      });
      expect(phone.notifications.scheduled.size).toBe(0);
      phone.notifications.scheduled.set(request.id, request);
      phone.notifications.granted = false;
      await reconcile();
      expect(phone.notifications.scheduled.size).toBe(0);
      expect(phone.location.running).toBe(false);
    } finally {
      await shell.shutdown();
    }
  },
);

it.each(["permission-lost", "resume-required"] as const)(
  "a late refresh cannot rearm a trip held for %s until the rider resumes",
  async (reason) => {
    const { shell, phone, session, repository } = await shellWithAlert();
    try {
      await repository.compareAndSwap(session.sessionId, session.revision, () => ({
        session: {
          ...session,
          revision: session.revision + 1,
          payload: {
            ...session.payload,
            refresh: { status: "in-flight", generation: 1, requestId: "late", attempts: 1 },
          },
        },
      }));
      if (reason === "permission-lost") phone.location.permission = "denied";
      else phone.location.running = false;
      phone.notifications.scheduled.clear();
      expect(await shell.navigation.recovery.reconcile("active")).toBe(reason);
      await shell.navigation.coordinator.applyTransitRefresh({
        ok: false,
        sessionId: session.sessionId,
        requestId: "late",
        generation: 1,
        failure: "unreachable",
      });
      expect((await repository.loadActive(NOW))?.revision).toBe(session.revision + 2);
      expect(phone.notifications.scheduled.size).toBe(0);
      phone.location.permission = "background";
      expect(await shell.navigation.recovery.resume()).toBe("session-started");
      expect(phone.notifications.scheduled.size).toBe(1);
    } finally {
      await shell.shutdown();
    }
  },
);
