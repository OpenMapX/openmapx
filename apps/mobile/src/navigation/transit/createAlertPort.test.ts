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
  const repository = new SessionRepository(database);
  const held = new Map<string, Notifications.NotificationRequestInput>();
  const clock = { value: NOW };
  const now = () => clock.value;
  const grant = { available: true };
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
  const create = () =>
    createAlertPort({
      repository,
      scheduler: new ExpoNotificationScheduler(),
      now,
      isAvailable: () => grant.available,
    });
  const port = create();
  const reconcile = () => port.reconcile("session-t1");
  const rows = () => repository.listScheduledAlerts("session-t1");
  const update = async (mutate: (session: TransitMobileSession) => void) => {
    const session = await repository.loadActive(now());
    if (session?.kind !== "transit") throw new Error("expected transit session");
    mutate(session);
    const result = await repository.compareAndSwap(session.sessionId, session.revision, () => ({
      session: { ...session, revision: session.revision + 1 },
    }));
    expect(result.ok).toBe(true);
  };
  const shift = (at: number) =>
    update((session) => {
      nth(nth(session.payload.startPackage.captures, 0).stops, 2).expectedDeparture = new Date(
        at,
      ).toISOString();
    });
  return { repository, port, held, create, reconcile, rows, shift, grant, clock, update, snapshot };
}

describe("alighting alerts through the Expo scheduler", () => {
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
    await context.repository.replaceScheduledAlerts("session-t1", [], NOW);
    await context.create().reconcile("session-t1");
    expect(schedule).toHaveBeenCalledTimes(3);
    expect(await context.rows()).toEqual([first]);
  });

  it("keeps an armed alert in the final five seconds while declining a new late request", async () => {
    const context = await harness();
    await context.repository.createPreparing(riding());
    await context.reconcile();
    const before = nth(await context.rows(), 0);
    context.clock.value = before.triggerAtMs - 1_000;
    await context.reconcile();
    expect(context.held.has(before.alertId)).toBe(true);
    context.held.clear();
    await context.reconcile();
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(await context.rows()).toEqual([]);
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
    const repository = new SessionRepository(phone.storage.file);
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
