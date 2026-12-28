import type {
  MobileNavigationSession,
  NativeSnapshot,
  TransitMobileSession,
} from "@openmapx/core/navigation";
import {
  type CarTripStart,
  type CoordinatorDeps,
  createProcessors,
  EffectRunner,
  NavigationCoordinator,
  type NavigationProcessor,
  type PermissionPort,
  type RefreshOutcome,
  type SessionEnded,
  type TripCommand,
  type TripReply,
} from "@openmapx/navigation-session";
import {
  FIXTURE_TOKEN,
  groundSessionFixture,
  transitItineraryFixture,
  transitSessionFixture,
  transitStartPackageFixture,
} from "@openmapx/navigation-session/testing";
import { migrateSessionSchema } from "../storage/migrations";
import { SessionRepository } from "../storage/SessionRepository";
import { openTestDatabase } from "../storage/testing/nodeSqliteDatabase";
import { nth } from "../testing/nth";

const NOW = 1_700_000_100_000;

/**
 * A processor that does the minimum a real one must: advance exactly one
 * revision and record the newest fix. Ground and transit behaviour belongs to
 * their own plans; what is under test here is ordering, precondition and
 * persist-before-effect behaviour, which is identical for both.
 */
function fakeGroundProcessor(): NavigationProcessor<"ground"> {
  return {
    kind: "ground",
    needsScheduleTicks: false,
    prepare: (_startPackage, context) => ({
      ok: true,
      session: groundSessionFixture({
        sessionId: context.sessionId,
        permissionMode: context.permissionMode,
        startedAtMs: context.nowMs,
        updatedAtMs: context.nowMs,
        expiresAtMs: context.nowMs + 60 * 60_000,
      }),
    }),
    processFixes: (session, fixes, nowMs) => {
      const { coords, accuracy, timestampMs } = nth(fixes, -1);
      return {
        session: {
          ...session,
          revision: session.revision + 1,
          updatedAtMs: nowMs,
          lastAcceptedFix: { coords, accuracy, timestampMs },
        },
        effects: [{ kind: "publish-snapshot", immediate: false }],
      };
    },
    replace: (session, _replacement, nowMs) => ({
      session: { ...session, revision: session.revision + 1, updatedAtMs: nowMs },
      effects: [{ kind: "publish-snapshot", immediate: true }],
    }),
    onConnectivityLost: (session) => ({ session }),
    onConnectivityRestored: (session) => ({ session }),
  };
}

/** A replacement that, like a transit one, supersedes alerts as well as publishing. */
function processorReplacingAlerts(): NavigationProcessor<"ground"> {
  return {
    ...fakeGroundProcessor(),
    replace: (session, _replacement, nowMs) => ({
      session: { ...session, revision: session.revision + 1, updatedAtMs: nowMs },
      effects: [
        { kind: "publish-snapshot", immediate: true },
        { kind: "reconcile-alerts", sessionId: session.sessionId },
        { kind: "cancel-session-alerts", sessionId: session.sessionId },
      ],
    }),
  };
}

interface Harness {
  database: ReturnType<typeof openTestDatabase>;
  coordinator: NavigationCoordinator;
  repository: SessionRepository;
  ended: SessionEnded[];
  effectLog: string[];
  observedAtStart: Array<MobileNavigationSession | null>;
  referenceRequests: string[];
  deps: CoordinatorDeps;
  permissions: PermissionPort;
  close: () => Promise<void>;
}

async function harness(
  overrides: {
    processor?: NavigationProcessor<"ground">;
    permission?: "background" | "foreground-only" | "denied";
    appActive?: boolean;
    failEffect?: string;
  } = {},
): Promise<Harness> {
  const database = openTestDatabase();
  await migrateSessionSchema(database, 1_000);
  const repository = new SessionRepository(database, "https://openmapx.com");

  const ended: SessionEnded[] = [];
  const effectLog: string[] = [];
  const observedAtStart: Array<MobileNavigationSession | null> = [];
  const referenceRequests: string[] = [];
  const fail = (label: string) => async () => {
    if (label === "driver.start") observedAtStart.push(await repository.loadActive(NOW));
    effectLog.push(label);
    if (overrides.failEffect === label) throw new Error(`${label} failed`);
  };

  const permissions: PermissionPort = {
    state: async () => "background",
    requestForStart: async () => overrides.permission ?? "background",
  };
  let sessionCounter = 0;
  const deps: CoordinatorDeps = {
    repository,
    processors: {
      ground: overrides.processor ?? fakeGroundProcessor(),
      transit: createProcessors().transit,
    },
    effects: new EffectRunner({
      driver: {
        start: fail("driver.start"),
        stop: fail("driver.stop"),
        updateProfile: fail("driver.updateProfile"),
        isRunning: async () => true,
      },
      audio: { speak: fail("audio.speak"), stop: fail("audio.stop") },
      alerts: { reconcile: fail("alerts.reconcile"), cancelSession: fail("alerts.cancelSession") },
      publish: { snapshot: fail("publish.snapshot") },
      remote: {
        reroute: fail("remote.reroute"),
        transitRefresh: fail("remote.transitRefresh"),
        references: async (routeId) => {
          referenceRequests.push(routeId);
        },
        hazards: fail("remote.hazards"),
        routeCheck: fail("remote.routeCheck"),
        shareUpdate: fail("remote.shareUpdate"),
        endShare: async (key) => {
          effectLog.push(`remote.endShare ${key}`);
        },
      },
      diagnostics: { record: () => undefined },
    }),
    page: { show: () => true, ended: (end) => ended.push(end) },
    isVisible: () => overrides.appActive !== false,
    permissions,
    driver: { isRunning: async () => true },
    diagnostics: { record: () => undefined },
    clock: () => NOW,
    newSessionId: () => {
      sessionCounter += 1;
      return `session-${sessionCounter}`;
    },
  };

  return {
    database,
    coordinator: new NavigationCoordinator(deps),
    repository,
    ended,
    effectLog,
    observedAtStart,
    referenceRequests,
    deps,
    permissions,
    close: () => database.closeAsync(),
  };
}

function cmd(
  type: TripCommand["type"],
  payload: unknown,
  about: { sessionId?: string } = {},
): TripCommand {
  return { type, payload, ...about } as TripCommand;
}

const START_PACKAGE = groundSessionFixture().payload.startPackage;

function code(reply: TripReply): string {
  return reply.type === "native.error" ? reply.payload.code : reply.type;
}

/** The trip a reply names, and its revision. */
function named(reply: TripReply): { sessionId: string; revision: number } {
  if (!("sessionId" in reply.payload)) throw new Error(`${code(reply)} names no trip`);
  return reply.payload;
}

/** Has the trip follow another route instead of the one it was started with. */
function replaceRoute({ coordinator }: Harness, sessionId: string): Promise<TripReply> {
  const { routeId } = START_PACKAGE;
  return coordinator.dispatch(
    cmd("session.replace", { startPackage: START_PACKAGE, replaces: routeId }, { sessionId }),
  );
}

function snapshotIn(reply: TripReply): NativeSnapshot {
  if (reply.type !== "snapshot.update") throw new Error(`${code(reply)} carries no snapshot`);
  return reply.payload.snapshot as NativeSnapshot;
}

/** Prepares and starts a session, the usual precondition for later commands. */
async function running(context: Harness) {
  const prepared = await context.coordinator.dispatch(
    cmd("session.prepare", { startPackage: START_PACKAGE }),
  );
  const { sessionId } = named(prepared);
  const started = await context.coordinator.dispatch(cmd("session.start", {}, { sessionId }));
  return { sessionId, started };
}

describe("NavigationCoordinator commands", () => {
  it("prepares a session at revision 1 without starting the driver", async () => {
    const context = await harness();

    const response = await context.coordinator.dispatch(
      cmd("session.prepare", { startPackage: START_PACKAGE }),
    );

    expect(code(response)).toBe("session.prepared");
    expect(named(response).revision).toBe(1);
    expect((await context.repository.loadActive(NOW))?.status).toBe("preparing");
    expect(context.effectLog).toEqual([]);
    await context.close();
  });

  it("refuses to prepare over a live session", async () => {
    const context = await harness();
    await running(context);

    const response = await context.coordinator.dispatch(
      cmd("session.prepare", { startPackage: START_PACKAGE }),
    );

    expect(code(response)).toBe("session-active");
    await context.close();
  });

  it("starts only after consent, and persists before the driver runs", async () => {
    const context = await harness({ permission: "foreground-only" });

    const { started } = await running(context);

    expect(code(started)).toBe("session.started");
    expect(context.observedAtStart).toEqual([
      expect.objectContaining({ status: "active", revision: 2, permissionMode: "foreground-only" }),
    ]);
    expect((await context.repository.loadActive(NOW))?.status).toBe("active");
    expect(context.effectLog).toEqual(["driver.start", "publish.snapshot"]);
    await context.close();
  });

  it("clears the session when consent is refused", async () => {
    const context = await harness({ permission: "denied" });

    const { started } = await running(context);

    expect(code(started)).toBe("permission-denied");
    expect(await context.repository.loadActive(NOW)).toBeNull();
    await context.close();
  });

  it("refuses to start while the app is not visible", async () => {
    const context = await harness({ appActive: false });

    const { started } = await running(context);

    expect(code(started)).toBe("app-not-visible");
    expect((await context.repository.loadActive(NOW))?.status).toBe("preparing");
    await context.close();
  });

  it("terminalises the session when the driver cannot start", async () => {
    const context = await harness({ failEffect: "driver.start" });

    const { started, sessionId } = await running(context);

    expect(code(started)).toBe("driver-start-failed");
    expect(await context.repository.loadActive(NOW)).toBeNull();
    expect((await context.repository.readTerminalAck(sessionId))?.finalStatus).toBe("error");
    await context.close();
  });

  it("starts a prepared trip once, whatever another page asks for", async () => {
    const context = await harness();
    const { sessionId } = await running(context);

    const again = await context.coordinator.dispatch(cmd("session.start", {}, { sessionId }));
    const stale = await context.coordinator.dispatch(
      cmd("session.start", {}, { sessionId: "the-page-before" }),
    );

    expect(code(again)).toBe("invalid-state");
    expect(code(stale)).toBe("revision-conflict");
    expect((await context.repository.loadActive(NOW))?.status).toBe("active");
    expect(context.effectLog.filter((entry) => entry === "driver.start")).toHaveLength(1);
    await context.close();
  });

  it("rejects a command for another session", async () => {
    const context = await harness();
    await running(context);

    const response = await replaceRoute(context, "someone-else");

    expect(code(response)).toBe("revision-conflict");
    await context.close();
  });

  it("advances exactly one revision per replace", async () => {
    const context = await harness();
    const { sessionId } = await running(context);

    const response = await replaceRoute(context, sessionId);

    expect(code(response)).toBe("session.replaced");
    expect(named(response).revision).toBe(3);
    expect((await context.repository.loadActive(NOW))?.revision).toBe(3);
    await context.close();
  });

  it("runs the replacement's effects after committing it", async () => {
    const context = await harness({ processor: processorReplacingAlerts() });
    const { sessionId } = await running(context);
    context.effectLog.length = 0;
    const run = context.deps.effects.run.bind(context.deps.effects);
    const revisionsSeenByEffects: Array<number | undefined> = [];
    jest.spyOn(context.deps.effects, "run").mockImplementation(async (effects) => {
      revisionsSeenByEffects.push((await context.repository.loadActive(NOW))?.revision);
      return run(effects);
    });

    const response = await replaceRoute(context, sessionId);

    expect(code(response)).toBe("session.replaced");
    expect(revisionsSeenByEffects).toEqual([3]);
    expect(context.effectLog).toEqual([
      "alerts.cancelSession",
      "alerts.reconcile",
      "publish.snapshot",
    ]);
    await context.close();
  });

  it("keeps a committed replacement when one of its effects fails", async () => {
    const context = await harness({
      processor: processorReplacingAlerts(),
      failEffect: "alerts.reconcile",
    });
    const { sessionId, started } = await running(context);
    expect(code(started)).toBe("session.started");
    context.effectLog.length = 0;

    const response = await replaceRoute(context, sessionId);

    expect(code(response)).toBe("session.replaced");
    expect((await context.repository.loadActive(NOW))?.revision).toBe(3);
    expect(context.effectLog).toEqual([
      "alerts.cancelSession",
      "alerts.reconcile",
      "publish.snapshot",
    ]);
    await context.close();
  });

  it("runs no effects for a replacement it refuses", async () => {
    const context = await harness();
    await running(context);
    context.effectLog.length = 0;

    const response = await replaceRoute(context, "someone-else");

    expect(code(response)).toBe("revision-conflict");
    expect(context.effectLog).toEqual([]);
    await context.close();
  });

  it("answers a snapshot request without mutating anything", async () => {
    const context = await harness();
    const { sessionId } = await running(context);

    const response = await context.coordinator.dispatch(cmd("snapshot.request", {}));

    expect(code(response)).toBe("snapshot.update");
    expect((await context.repository.loadActive(NOW))?.revision).toBe(2);
    expect(snapshotIn(response).sessionId).toBe(sessionId);
    await context.close();
  });

  it("answers a snapshot request with an empty snapshot when nothing is active", async () => {
    const context = await harness();

    const response = await context.coordinator.dispatch(cmd("snapshot.request", {}));

    expect(response.payload).toEqual({ snapshot: {} });
    await context.close();
  });

  it("stops once and treats a repeat as success", async () => {
    const context = await harness();
    const { sessionId } = await running(context);

    await context.coordinator.handleLocationBatch({
      locations: [{ timestamp: NOW, coords: { latitude: 50.11, longitude: 8.68, accuracy: 5 } }],
    });
    const first = await context.coordinator.dispatch(cmd("session.stop", {}, { sessionId }));
    const second = await context.coordinator.dispatch(cmd("session.stop", {}, { sessionId }));

    expect(code(first)).toBe("session.stopped");
    expect(code(second)).toBe("session.stopped");
    expect(await context.repository.loadActive(NOW)).toBeNull();
    expect(context.effectLog.filter((entry) => entry === "driver.stop")).toHaveLength(1);
    expect(context.effectLog.filter((entry) => entry === "driver.start")).toHaveLength(1);
    await context.close();
  });

  it("never ends the trip after the one that a repeated stop was meant for", async () => {
    const context = await harness();
    const { sessionId } = await running(context);
    await context.coordinator.dispatch(cmd("session.stop", {}, { sessionId }));
    const next = await running(context);
    expect(next.sessionId).not.toBe(sessionId);

    for (const type of ["session.stop", "session.complete"] as const) {
      for (const meant of [{ sessionId }, {}]) {
        const reply = await context.coordinator.dispatch(cmd(type, {}, meant));
        expect(code(reply)).toBe("revision-conflict");
      }
    }
    expect((await context.repository.loadActive(NOW))?.sessionId).toBe(next.sessionId);
    await context.close();
  });

  it("answers a stop that names no trip, when there is none, with no-session", async () => {
    const context = await harness();

    const response = await context.coordinator.dispatch(cmd("session.stop", {}));

    expect(response).toMatchObject({ type: "native.error", payload: { code: "no-session" } });
    await context.close();
  });

  it("processes no batch of its own when a trip by car starts", async () => {
    const context = await harness();
    const batch = jest.spyOn(context.coordinator, "handleLocationBatch");
    expect(code((await running(context)).started)).toBe("session.started");
    expect(batch).not.toHaveBeenCalled();
    await context.close();
  });
});

describe("NavigationCoordinator location batches", () => {
  const fix = (timestamp: number, longitude = 8.68) => ({
    timestamp,
    coords: { latitude: 50.11, longitude, accuracy: 5 },
  });

  it("stops a location stream that no session owns", async () => {
    const context = await harness();
    const run = jest.spyOn(context.deps.effects, "run");

    await context.coordinator.handleLocationBatch({ locations: [fix(NOW)] });

    expect(run).toHaveBeenCalledWith([{ kind: "stop-location" }, { kind: "reconcile-surface" }]);
    expect(context.effectLog).toEqual(["driver.stop"]);
    await context.close();
  });

  it("stops the stream of a trip whose end was committed without stopping it", async () => {
    const context = await harness();
    const { sessionId } = await running(context);
    // The row is gone but its stop never ran, as when the process dies in between.
    await context.repository.terminate(sessionId, "stopped", NOW);
    context.effectLog.length = 0;

    await context.coordinator.handleLocationBatch({ locations: [fix(NOW)] });

    expect(context.effectLog).toEqual(["driver.stop"]);
    expect(await context.repository.loadActive(NOW)).toBeNull();
    await context.close();
  });

  it("does not stop the stream a start queued behind the batch then starts", async () => {
    const context = await harness();

    const early = context.coordinator.handleLocationBatch({ locations: [fix(NOW)] });
    const { started } = await running(context);
    await early;
    await context.coordinator.handleLocationBatch({ locations: [fix(NOW)] });

    expect(code(started)).toBe("session.started");
    expect(context.effectLog).toEqual([
      "driver.stop",
      "driver.start",
      "publish.snapshot",
      "publish.snapshot",
    ]);
    expect((await context.repository.loadActive(NOW))?.status).toBe("active");
    await context.close();
  });

  it("ignores a batch for a session that is only preparing", async () => {
    const context = await harness();
    await context.coordinator.dispatch(cmd("session.prepare", { startPackage: START_PACKAGE }));

    await context.coordinator.handleLocationBatch({ locations: [fix(NOW)] });

    expect((await context.repository.loadActive(NOW))?.revision).toBe(1);
    expect(context.effectLog).not.toContain("driver.stop");
    await context.close();
  });

  it("commits one revision per batch and publishes afterwards", async () => {
    const context = await harness();
    await running(context);

    await context.coordinator.handleLocationBatch({ locations: [fix(NOW - 1_000), fix(NOW)] });

    const session = await context.repository.loadActive(NOW);
    expect(session?.revision).toBe(3);
    expect(session?.lastAcceptedFix?.timestampMs).toBe(NOW);
    expect(context.effectLog.at(-1)).toBe("publish.snapshot");
    await context.close();
  });

  it("sorts, deduplicates and clips a batch to the newest accepted fix", async () => {
    const context = await harness();
    await running(context);
    await context.coordinator.handleLocationBatch({ locations: [fix(NOW)] });
    const revisionAfterFirst = (await context.repository.loadActive(NOW))?.revision;

    // Every fix here is older than or equal to the watermark.
    await context.coordinator.handleLocationBatch({
      locations: [fix(NOW - 5_000), fix(NOW), fix(NOW - 1_000)],
    });

    expect((await context.repository.loadActive(NOW))?.revision).toBe(revisionAfterFirst);
    await context.close();
  });

  it("drops structurally invalid fixes rather than the whole batch", async () => {
    const context = await harness();
    await running(context);

    await context.coordinator.handleLocationBatch({
      locations: [
        { timestamp: NOW, coords: { latitude: 999, longitude: 0, accuracy: 5 } },
        fix(NOW + 1_000),
      ] as never,
    });

    expect((await context.repository.loadActive(NOW))?.lastAcceptedFix?.timestampMs).toBe(
      NOW + 1_000,
    );
    await context.close();
  });

  it("expires a session that outlived its lifetime instead of advancing it", async () => {
    const context = await harness();
    const { sessionId } = await running(context);
    const stale = groundSessionFixture({
      sessionId,
      status: "active",
      revision: 5,
      startedAtMs: NOW - 60_000,
      updatedAtMs: NOW - 60_000,
      expiresAtMs: NOW - 1_000,
    });
    await context.repository.terminate(sessionId, "stopped", NOW);
    await context.repository.createPreparing(stale as MobileNavigationSession);
    await context.repository.replaceScheduledAlerts(
      stale,
      [{ alertId: "expired-alert", legIndex: 0, triggerAtMs: NOW + 1000 }],
      NOW,
    );

    await context.coordinator.handleLocationBatch({ locations: [fix(NOW)] });

    expect(await context.repository.loadActive(NOW)).toBeNull();
    expect((await context.repository.readTerminalAck(sessionId))?.finalStatus).toBe("expired");
    const rows = Object.fromEntries(
      (await context.repository.describeContents()).map((row) => [row.table, row.rows]),
    );
    expect(rows.scheduled_alerts).toBe(0);
    await context.close();
  });

  it("never rejects, whatever the batch contains", async () => {
    const context = await harness();
    await running(context);

    await expect(
      context.coordinator.handleLocationBatch({ locations: undefined as never }),
    ).resolves.toBeUndefined();
    await context.close();
  });
});

describe("NavigationCoordinator serialization", () => {
  const fix = (timestamp: number) => ({
    timestamp,
    coords: { latitude: 50.11, longitude: 8.68, accuracy: 5 },
  });

  it("keeps revisions monotonic when a command and a batch race", async () => {
    const context = await harness();
    const { sessionId } = await running(context);

    await Promise.all([
      context.coordinator.handleLocationBatch({ locations: [fix(NOW)] }),
      replaceRoute(context, sessionId),
      context.coordinator.handleLocationBatch({ locations: [fix(NOW + 1_000)] }),
    ]);

    expect((await context.repository.loadActive(NOW))?.revision).toBe(5);
    await context.close();
  });

  it("keeps the session start cutoff after a route replacement", async () => {
    const context = await harness();
    const { sessionId } = await running(context);
    const replaced = await replaceRoute(context, sessionId);
    expect(replaced?.type).toBe("session.replaced");
    await context.coordinator.handleLocationBatch({ locations: [fix(NOW - 1)] });
    expect((await context.repository.loadActive(NOW))?.lastAcceptedFix).toBeFalsy();
    await context.close();
  });

  it("does not resurrect a session with a batch that arrives after the stop", async () => {
    const context = await harness();
    const { sessionId } = await running(context);

    await Promise.all([
      context.coordinator.dispatch(cmd("session.stop", {}, { sessionId })),
      context.coordinator.handleLocationBatch({ locations: [fix(NOW)] }),
    ]);

    expect(await context.repository.loadActive(NOW)).toBeNull();
    await context.close();
  });

  it("retries a background batch once when another writer wins the revision", async () => {
    const context = await harness();
    const { sessionId } = await running(context);

    // The foreground app and the headless task are separate coordinators over
    // one database, so a conflict is genuinely reachable — unlike within a
    // single instance, where the serial queue prevents it. This stands in for
    // that second writer by committing between the batch's read and its swap.
    let intercepted = false;
    const original = context.repository.compareAndSwap.bind(context.repository);
    jest
      .spyOn(context.repository, "compareAndSwap")
      .mockImplementation(async (id, expected, mutate) => {
        if (!intercepted) {
          intercepted = true;
          await original(id, expected, (session) => ({
            session: { ...session, revision: session.revision + 1 },
          }));
        }
        return original(id, expected, mutate);
      });

    await context.coordinator.handleLocationBatch({ locations: [fix(NOW)] });

    // Revision 3 came from the competing writer, 4 from the retried batch.
    const session = await context.repository.loadActive(NOW);
    expect(session?.revision).toBe(4);
    expect(session?.lastAcceptedFix?.timestampMs).toBe(NOW);
    expect(sessionId).toBeTruthy();
    await context.close();
  });

  it("gives up rather than retrying a batch forever", async () => {
    const context = await harness();
    await running(context);
    const original = context.repository.compareAndSwap.bind(context.repository);
    jest
      .spyOn(context.repository, "compareAndSwap")
      .mockImplementation(async (id, expected, mutate) => {
        await original(id, expected, (session) => ({
          session: { ...session, revision: session.revision + 1 },
        }));
        return original(id, expected, mutate);
      });

    await context.coordinator.handleLocationBatch({ locations: [fix(NOW)] });

    // Two competing commits, no batch commit: the batch stops trying instead of
    // spinning against a writer it can never beat.
    expect((await context.repository.loadActive(NOW))?.revision).toBe(4);
    expect((await context.repository.loadActive(NOW))?.lastAcceptedFix).toBeUndefined();
    await context.close();
  });
});

describe("NavigationCoordinator storage cleanup", () => {
  const fix = (timestamp: number) => ({
    timestamp,
    coords: { latitude: 50.11, longitude: 8.68, accuracy: 5 },
  });

  /** The developer-only dump: row counts and column names, never values. */
  async function dump(context: Harness) {
    return context.repository.describeContents();
  }

  it.each(["session.stop", "session.complete"] as const)(
    "leaves nothing location-bearing after %s",
    async (command) => {
      const context = await harness();
      const { sessionId } = await running(context);
      await context.coordinator.handleLocationBatch({ locations: [fix(NOW)] });
      const current = await context.repository.loadActive(NOW);
      if (!current) throw new Error("Missing session");
      await context.repository.replaceScheduledAlerts(
        current,
        [{ alertId: "a1", legIndex: 0, triggerAtMs: NOW }],
        NOW,
      );

      await context.coordinator.dispatch(cmd(command, {}, { sessionId }));

      const rows = Object.fromEntries((await dump(context)).map((e) => [e.table, e.rows]));
      expect(rows.active_navigation).toBe(0);
      expect(rows.scheduled_alerts).toBe(0);
      // The acknowledgement survives, because a reloaded page needs an outcome.
      expect(rows.terminal_ack).toBe(1);
      const ack = await context.repository.readTerminalAck(sessionId);
      expect(ack).toEqual({
        sessionId,
        kind: "ground",
        finalStatus: command === "session.complete" ? "arrived" : "stopped",
        finalRevision: expect.any(Number),
        completedAtMs: NOW,
      });
      await context.close();
    },
  );
});

describe("NavigationCoordinator effects", () => {
  it("continues cleanup when one effect fails", async () => {
    const context = await harness({ failEffect: "audio.stop" });
    const { sessionId } = await running(context);
    context.effectLog.length = 0;

    await context.coordinator.dispatch(cmd("session.stop", {}, { sessionId }));

    expect(context.effectLog).toEqual([
      "driver.stop",
      "alerts.cancelSession",
      "audio.stop",
      "publish.snapshot",
    ]);
    await context.close();
  });

  it("strips captured transit refresh material from the requested snapshot", async () => {
    const context = await harness();
    const transit = transitSessionFixture();
    transit.payload.refreshToken = "private-refresh-material";
    await context.repository.createPreparing(transit);

    const response = await context.coordinator.dispatch(cmd("snapshot.request", {}));

    expect(response?.payload).toMatchObject({
      snapshot: { kind: "transit", sessionId: transit.sessionId, type: "full" },
    });
    expect(JSON.stringify(response.payload)).not.toContain("private-refresh-material");
    expect(JSON.stringify(response.payload)).not.toContain("refreshToken");
    await context.close();
  });
});

describe("NavigationCoordinator reroute answers", () => {
  /** A running session whose engine has asked for reroute `requestId`. */
  async function awaitingReroute(context: Harness, requestId = "reroute-1") {
    const { sessionId } = await running(context);
    const current = await context.repository.loadActive(NOW);
    if (current?.kind !== "ground") throw new Error("no ground session");
    await context.repository.compareAndSwap(sessionId, current.revision, (session) => ({
      session: {
        ...session,
        revision: session.revision + 1,
        payload: {
          ...(session as typeof current).payload,
          reroute: { status: "pending", requestId, attempts: 2 },
        },
      } as MobileNavigationSession,
      effects: [],
    }));
    const pending = await context.repository.loadActive(NOW);
    return { sessionId, revision: pending?.revision ?? 0 };
  }

  const groundOf = async (context: Harness) => {
    const session = await context.repository.loadActive(NOW);
    if (session?.kind !== "ground") throw new Error("no ground session");
    return session;
  };

  it("replaces the route and clears the failure history for the current request", async () => {
    const context = await harness();
    const { revision } = await awaitingReroute(context);

    await context.coordinator.applyReroute({
      requestId: "reroute-1",
      route: START_PACKAGE,
    });

    const session = await groundOf(context);
    expect(session.revision).toBe(revision + 1);
    expect(session.payload.reroute).toEqual({ status: "idle", attempts: 0 });
    expect(context.effectLog).toContain("publish.snapshot");
    await context.close();
  });

  it("drops an answer to a request the session no longer waits for", async () => {
    const context = await harness();
    const { revision } = await awaitingReroute(context, "reroute-2");

    await context.coordinator.applyReroute({
      requestId: "reroute-1",
      route: START_PACKAGE,
    });

    expect((await groundOf(context)).revision).toBe(revision);
    await context.close();
  });

  it("records a failure with a backoff so the engine can ask again later", async () => {
    const context = await harness();
    await awaitingReroute(context);

    await context.coordinator.applyReroute({
      requestId: "reroute-1",
      code: "network",
    });

    const { reroute } = (await groundOf(context)).payload;
    expect(reroute.status).toBe("pending");
    expect(reroute.attempts).toBe(3);
    expect(reroute.lastFailureCode).toBe("network");
    expect(reroute.nextAttemptAtMs).toBeGreaterThan(NOW);
    await context.close();
  });

  it("does nothing once the session has stopped", async () => {
    const context = await harness();
    const { sessionId } = await awaitingReroute(context);
    await context.coordinator.dispatch(cmd("session.stop", {}, { sessionId }));

    await context.coordinator.applyReroute({
      requestId: "reroute-1",
      route: START_PACKAGE,
    });

    expect(await context.repository.loadActive(NOW)).toBeNull();
    await context.close();
  });
});

describe("native rider action authority", () => {
  it.each(["walking", "waiting-to-board"] as const)(
    "commits against journey identity despite intervening revisions/phase %s, and deduplicates retries",
    async (phase) => {
      const context = await harness();
      const s = transitSessionFixture({ revision: 9 });
      if (phase === "waiting-to-board") {
        s.payload.tickState.currentLegIndex = 1;
        s.payload.tickState.phase = phase;
      }
      await context.repository.createPreparing(s);
      const payload = {
        actionId: "board-1",
        itineraryFingerprint: s.payload.startPackage.itineraryFingerprint,
        expectedPhase: "walking",
        type: "board",
        legIndex: 1,
      };
      const response = await context.coordinator.dispatch(
        cmd("transit.action", payload, { sessionId: s.sessionId }),
      );
      expect(code(response)).toBe("session.updated");
      const saved = await context.repository.loadActive(NOW);
      expect(saved?.kind === "transit" && saved.payload.tickState.phase).toBe("riding");
      expect(saved?.revision).toBe(10);
      const duplicate = await context.coordinator.dispatch(
        cmd("transit.action", payload, { sessionId: s.sessionId }),
      );
      expect(code(duplicate)).toBe("session.updated");
      expect((await context.repository.loadActive(NOW))?.revision).toBe(10);
      const wrong = await context.coordinator.dispatch(
        cmd(
          "transit.action",
          { ...payload, actionId: "wrong", itineraryFingerprint: "other" },
          { sessionId: s.sessionId },
        ),
      );
      expect(code(wrong)).toBe("revision-conflict");
      await context.close();
    },
  );
});

describe("native stop", () => {
  it("ends the trip it was shown for, and tells the page", async () => {
    const h = await harness();
    try {
      await h.repository.createPreparing(groundSessionFixture({ status: "active" }));
      expect(await h.coordinator.stopNatively("old-session")).toBe(false);
      expect((await h.repository.loadActive(NOW))?.sessionId).toBe("session-1");
      expect(await h.coordinator.stopNatively("session-1")).toBe(true);
      expect(await h.repository.loadActive(NOW)).toBeNull();
      expect(h.ended).toEqual([
        { sessionId: "session-1", finalStatus: "stopped", revision: expect.any(Number) },
      ]);
      expect(h.effectLog).toContain("driver.stop");
      expect(await h.coordinator.stopNatively("session-1")).toBe(false);
    } finally {
      await h.close();
    }
  });
});

describe("a trip started from the car", () => {
  const startFromCar = (h: Harness, start: Partial<CarTripStart> = {}) =>
    h.coordinator.startCarTrip({
      startPackage: START_PACKAGE,
      allowed: () => true,
      valid: () => true,
      canStartLocation: async () => true,
      commit: (...change) => h.repository.commitCarStart(...change),
      ...start,
    });

  it("starts while the phone shows nothing, unless the car's host does not allow it", async () => {
    const h = await harness({ appActive: false, permission: "background" });
    try {
      expect(code(await startFromCar(h, { allowed: () => false }))).toBe("app-not-visible");
      expect(h.effectLog).toEqual([]);
      const result = await startFromCar(h);
      expect(code(result)).toBe("session.started");
      expect(await h.repository.loadActive(NOW)).toMatchObject({
        ...named(result),
        status: "active",
        permissionMode: "background",
      });
      expect(h.effectLog.filter((entry) => entry === "driver.start")).toHaveLength(1);
    } finally {
      await h.close();
    }
  });
  it("refuses a start that is no longer wanted, and one over a trip it does not name", async () => {
    const h = await harness({ appActive: false, permission: "background" });
    try {
      expect(code(await startFromCar(h, { valid: () => false }))).toBe("invalid-state");
      expect(h.effectLog).toEqual([]);
      const { sessionId } = named(await startFromCar(h));
      expect(code(await startFromCar(h))).toBe("session-active");
      expect((await h.repository.loadActive(NOW))?.sessionId).toBe(sessionId);
      expect(code(await startFromCar(h, { replaceSessionId: sessionId }))).toBe("session.started");
      expect(h.effectLog.filter((entry) => entry === "driver.stop")).toHaveLength(1);
    } finally {
      await h.close();
    }
  });
  it("tells the people who followed the trip it replaces that it is over", async () => {
    const h = await harness({ appActive: false, permission: "background" });
    try {
      const { sessionId } = named(await startFromCar(h));
      const sharing = { publishKey: "key", token: "token", ownerId: "me" };
      await h.coordinator.dispatch(
        cmd("sharing.update", { action: "start", sharing }, { sessionId }),
      );
      const replaced = await startFromCar(h, { replaceSessionId: sessionId });
      expect(h.effectLog.filter((entry) => entry.startsWith("remote.endShare"))).toEqual([
        "remote.endShare key",
      ]);
      const next = await h.repository.loadActive(NOW);
      expect(next).toMatchObject(named(replaced));
      expect(next).not.toHaveProperty("sharing");
    } finally {
      await h.close();
    }
  });
  it("goes on with the running location stream when the system would not start a new one", async () => {
    const h = await harness({ appActive: false, permission: "background" });
    try {
      const { sessionId } = named(await startFromCar(h));
      h.effectLog.length = 0;
      let asked: string | undefined;
      const replaced = await startFromCar(h, {
        replaceSessionId: sessionId,
        canStartLocation: async () => {
          asked = (await h.repository.loadActive(NOW))?.sessionId;
          return false;
        },
      });
      expect(code(replaced)).toBe("session.started");
      expect(h.effectLog).not.toContain("driver.stop");
      expect(h.effectLog).toContain("driver.start");
      // Any earlier, and the phone could be locked between the answer and the stop.
      expect(asked).toBe(named(replaced).sessionId);
    } finally {
      await h.close();
    }
  });
  it("shows nothing of a replacement whose positions cannot be started", async () => {
    const overrides = { appActive: false, permission: "background" as const, failEffect: "" };
    const h = await harness(overrides);
    try {
      const { sessionId } = named(await startFromCar(h));
      overrides.failEffect = "driver.start";
      const run = jest.spyOn(h.deps.effects, "run");
      const failed = await startFromCar(h, { replaceSessionId: sessionId });
      expect(code(failed)).toBe("driver-start-failed");
      const kinds = run.mock.calls.flatMap(([effects]) => effects.map(({ kind }) => kind));
      expect(kinds.slice(0, kinds.indexOf("start-location"))).toEqual([
        "stop-location",
        "stop-audio",
        "cancel-session-alerts",
      ]);
      expect(await h.repository.loadActive(NOW)).toBeNull();
    } finally {
      await h.close();
    }
  });
  it("prepares the location between the previous trip's stream and its own", async () => {
    const h = await harness({ appActive: false, permission: "background" });
    try {
      const { sessionId } = named(await startFromCar(h));
      h.effectLog.length = 0;
      const prepareLocation = jest.fn(async (id: string) => void h.effectLog.push(`prepare ${id}`));
      const refused = await startFromCar(h, { prepareLocation });
      expect(code(refused)).toBe("session-active");
      expect(prepareLocation).not.toHaveBeenCalled();
      const replaced = await startFromCar(h, { replaceSessionId: sessionId, prepareLocation });
      expect(
        h.effectLog.filter((entry) => entry.startsWith("driver") || entry.startsWith("prepare")),
      ).toEqual(["driver.stop", `prepare ${named(replaced).sessionId}`, "driver.start"]);
    } finally {
      await h.close();
    }
  });
  it("starts no location service for a trip whose location could not be prepared", async () => {
    const h = await harness({ appActive: false, permission: "background" });
    try {
      const failed = await startFromCar(h, {
        prepareLocation: async () => {
          throw new Error("no replay");
        },
      });
      expect(code(failed)).toBe("driver-start-failed");
      expect(h.effectLog).not.toContain("driver.start");
      expect(await h.repository.loadActive(NOW)).toBeNull();
    } finally {
      await h.close();
    }
  });
  it.each([1, 2])(
    "preserves the current trip when a replacement loses authority during permission check %i",
    async (at) => {
      const h = await harness({ appActive: false, permission: "background" });
      try {
        const { sessionId } = named(await startFromCar(h));
        let valid = true;
        let reads = 0;
        h.permissions.state = async () => {
          if (++reads === at) valid = false;
          return "background";
        };
        const response = await startFromCar(h, { valid: () => valid, replaceSessionId: sessionId });
        expect(code(response)).toBe("invalid-state");
        expect((await h.repository.loadActive(NOW))?.sessionId).toBe(sessionId);
        expect(h.effectLog).not.toContain("driver.stop");
      } finally {
        await h.close();
      }
    },
  );
  it.each([false, true])(
    "rolls back car Start when preview expires during the session write (replacement %s)",
    async (replace) => {
      const h = await harness({ appActive: false, permission: "background" });
      try {
        const replaceSessionId = replace ? named(await startFromCar(h)).sessionId : undefined;
        const transaction = h.database.withExclusiveTransactionAsync.bind(h.database);
        let valid = true;
        h.database.withExclusiveTransactionAsync = (task) =>
          transaction(async (tx) => {
            const run = tx.runAsync.bind(tx);
            const spy = jest.spyOn(tx, "runAsync").mockImplementation(async (sql, args) => {
              const result = await run(sql, args);
              if (sql.includes("active_navigation")) valid = false;
              return result;
            });
            try {
              await task(tx);
            } finally {
              spy.mockRestore();
            }
          });
        const response = await startFromCar(h, { valid: () => valid, replaceSessionId });
        expect(code(response)).toBe("invalid-state");
        const remaining = await h.repository.loadActive(NOW);
        expect(remaining?.sessionId).toBe(replaceSessionId);
        if (replaceSessionId)
          expect(await h.repository.readTerminalAck(replaceSessionId)).toBeNull();
        expect(h.effectLog).not.toContain("driver.stop");
      } finally {
        await h.close();
      }
    },
  );

  it("requires the background grant even when a host is connected", async () => {
    const h = await harness({ appActive: false, permission: "foreground-only" });
    h.permissions.state = async () => "foreground";
    try {
      expect(code(await startFromCar(h))).toBe("app-not-visible");
      expect(h.effectLog).toEqual([]);
    } finally {
      await h.close();
    }
  });
});

it("updates hosted captures without resurrecting an itinerary refresh handle", async () => {
  const context = await harness();
  const s = transitSessionFixture();
  s.payload.refreshToken = null;
  s.payload.refresh = {
    status: "in-flight",
    generation: 2,
    requestId: "captures-only",
    attempts: 0,
  };
  await context.repository.createPreparing(s);
  await context.coordinator.applyTransitRefresh({
    ok: true,
    requestId: "captures-only",
    generation: 2,
    capturesOnly: true,
    itinerary: s.payload.startPackage.itinerary,
    journeys: {},
  });
  const updated = await context.repository.loadActive(NOW);
  expect(updated?.kind).toBe("transit");
  if (updated?.kind !== "transit") throw new Error("Missing session");
  expect(updated.payload.refreshToken).toBeNull();
  expect(updated.payload.refresh.status).toBe("ready");
  await context.close();
});

describe("transit refresh answers", () => {
  const REQUEST = "session-t1:refresh:3";

  async function awaitingRefresh(adjust: (session: TransitMobileSession) => void = () => {}) {
    const context = await harness();
    const session = transitSessionFixture({ revision: 4 });
    session.payload.refresh = {
      status: "in-flight",
      generation: 3,
      requestId: REQUEST,
      attempts: 0,
    };
    adjust(session);
    await context.repository.createPreparing(session);
    return { context, session };
  }

  function answer(overrides: Partial<Extract<RefreshOutcome, { ok: true }>> = {}): RefreshOutcome {
    return {
      ok: true,
      requestId: REQUEST,
      generation: 3,
      itinerary: { ...transitItineraryFixture(), refreshToken: "tok_next" },
      journeys: {},
      ...overrides,
    };
  }

  async function saved(context: Harness): Promise<TransitMobileSession> {
    const session = await context.repository.loadActive(NOW);
    if (session?.kind !== "transit") throw new Error("Missing transit session");
    return session;
  }

  it.each([
    ["an older generation", { generation: 2 }],
    ["an earlier request", { requestId: "session-t1:refresh:2" }],
  ])("drops an answer meant for %s", async (_label, overrides) => {
    const { context } = await awaitingRefresh();
    try {
      await context.coordinator.applyTransitRefresh(answer(overrides));
      const session = await saved(context);
      expect(session.revision).toBe(4);
      expect(session.payload.refreshToken).toBe(FIXTURE_TOKEN);
      expect(context.effectLog).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("drops an answer when no refresh is in flight", async () => {
    const { context } = await awaitingRefresh((session) => {
      session.payload.refresh = { status: "ready", generation: 3, attempts: 0 };
    });
    try {
      await context.coordinator.applyTransitRefresh(answer());
      expect((await saved(context)).revision).toBe(4);
      expect(context.effectLog).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("adopts a refreshed itinerary for the same journey with its rotated token", async () => {
    const { context } = await awaitingRefresh();
    const itinerary = transitItineraryFixture();
    nth(itinerary.legs, 1).endTime = "2026-08-09T08:44:00Z";
    try {
      await context.coordinator.applyTransitRefresh(
        answer({ itinerary: { ...itinerary, refreshToken: "tok_next" } }),
      );
      const session = await saved(context);
      expect(session.revision).toBe(5);
      expect(session.payload.refreshToken).toBe("tok_next");
      expect(session.payload.navigationDataRevision).toBe(1);
      expect(session.payload.refresh).toMatchObject({ status: "ready", generation: 3 });
      expect(
        nth(
          (session.payload.startPackage.itinerary as { legs: Array<{ endTime: string }> }).legs,
          1,
        ).endTime,
      ).toBe("2026-08-09T08:44:00Z");
      expect(context.effectLog).toEqual(["alerts.reconcile", "publish.snapshot"]);
    } finally {
      await context.close();
    }
  });

  it("keeps the current handle and marks predictions stale after an empty capture refresh", async () => {
    const { context, session: before } = await awaitingRefresh();
    try {
      await context.coordinator.applyTransitRefresh(
        answer({ itinerary: before.payload.startPackage.itinerary, capturesOnly: true }),
      );
      const session = await saved(context);
      expect(session.payload.refreshToken).toBe(FIXTURE_TOKEN);
      expect(session.payload.refresh).toMatchObject({ status: "ready", outdated: true });
    } finally {
      await context.close();
    }
  });

  it("updates the captured stops' predictions from the refetched journeys", async () => {
    const { context } = await awaitingRefresh();
    const stops = nth(transitStartPackageFixture().captures, 0).stops.map((stop) => ({ ...stop }));
    const journey = stops.map((stop) =>
      stop.stopId === "stop-d"
        ? { ...stop, expectedArrival: "2026-08-09T08:44:00Z", platform: "7" }
        : stop,
    );
    try {
      await context.coordinator.applyTransitRefresh(answer({ journeys: { "trip-1": journey } }));
      const capture = nth((await saved(context)).payload.startPackage.captures, 0);
      expect(capture.stops.map((stop) => stop.stopId)).toEqual(stops.map((stop) => stop.stopId));
      expect(capture.stops[3]).toMatchObject({
        expectedArrival: "2026-08-09T08:44:00Z",
        platform: "7",
      });
    } finally {
      await context.close();
    }
  });

  it("refuses an itinerary for a different journey and keeps the one being followed", async () => {
    const { context, session: before } = await awaitingRefresh();
    const itinerary = transitItineraryFixture();
    nth(itinerary.legs, 1).tripId = "trip-2";
    try {
      await context.coordinator.applyTransitRefresh(answer({ itinerary }));
      const session = await saved(context);
      expect(session.revision).toBe(5);
      expect(session.payload.startPackage.itinerary).toEqual(before.payload.startPackage.itinerary);
      expect(session.payload.refresh.status).toBe("broken");
      // A broken chain gives up its handle; the captured journey stays polled.
      expect(session.payload.refreshToken).toBeNull();
      expect(context.effectLog).toEqual(["alerts.reconcile", "publish.snapshot"]);
    } finally {
      await context.close();
    }
  });

  it("refuses an itinerary the start package schema rejects", async () => {
    const { context } = await awaitingRefresh();
    try {
      await context.coordinator.applyTransitRefresh(answer({ itinerary: "not an itinerary" }));
      const session = await saved(context);
      expect(session.payload.refresh.status).toBe("broken");
      expect(session.payload.navigationDataRevision).toBeUndefined();
    } finally {
      await context.close();
    }
  });

  it("asks again with the same handle after a request that was not carried out", async () => {
    const { context } = await awaitingRefresh();
    try {
      await context.coordinator.applyTransitRefresh({
        ok: false,
        requestId: REQUEST,
        generation: 3,
        failure: "retryable",
      });
      const session = await saved(context);
      expect(session.revision).toBe(5);
      expect(session.payload.refresh).toMatchObject({ status: "ready", attempts: 1 });
      expect(session.payload.refreshToken).toBe(FIXTURE_TOKEN);
    } finally {
      await context.close();
    }
  });

  it("counts an ambiguous answer against the same handle", async () => {
    const { context } = await awaitingRefresh();
    try {
      await context.coordinator.applyTransitRefresh({
        ok: false,
        requestId: REQUEST,
        generation: 3,
        failure: "ambiguous",
      });
      const session = await saved(context);
      expect(session.payload.refresh).toMatchObject({ status: "ready", ambiguousAttempts: 1 });
      expect(session.payload.refreshToken).toBe(FIXTURE_TOKEN);
    } finally {
      await context.close();
    }
  });

  it("restarts guidance on the active walk when the refreshed walk changed", async () => {
    const { context } = await awaitingRefresh((session) => {
      session.payload.tickState.currentWalkStepIndex = 2;
    });
    const itinerary = transitItineraryFixture();
    Object.assign(nth(itinerary.legs, 0), {
      steps: [{ instruction: "DEPART", distanceMeters: 120 }],
    });
    try {
      await context.coordinator.applyTransitRefresh(answer({ itinerary }));
      const session = await saved(context);
      expect(session.payload.tickState).toMatchObject({
        currentWalkStepIndex: 0,
        reachedStepEnd: false,
        walkRevision: 1,
      });
      expect(session.payload.progress).toMatchObject({ currentLegIndex: 0 });
    } finally {
      await context.close();
    }
  });

  it("retires the repaired final walk when a refresh replaces it after Undo", async () => {
    const { context } = await awaitingRefresh(({ payload }) => {
      Object.assign(payload.tickState, {
        currentLegIndex: 1,
        phase: "riding",
        walkRevision: 1,
        repairedWalkLegIndex: 2,
      });
      const legs = (payload.startPackage.itinerary as { legs: Record<string, unknown>[] }).legs;
      nth(legs, 2).durationSeconds = 2400;
    });
    try {
      await context.coordinator.applyTransitRefresh(answer());
      const { payload } = await saved(context);
      const legs = (payload.startPackage.itinerary as { legs: Record<string, unknown>[] }).legs;
      expect(nth(legs, 2).durationSeconds).not.toBe(2400);
      expect(payload.tickState.repairedWalkLegIndex).toBeUndefined();
    } finally {
      await context.close();
    }
  });

  it("keeps a repaired walk's own route when the refresh does not move its target", async () => {
    const repaired = { type: "LineString", coordinates: [[8.6, 50.1]] };
    const { context } = await awaitingRefresh((session) => {
      session.payload.tickState.walkRevision = 1;
      session.payload.tickState.repairedWalkLegIndex = 0;
      session.payload.tickState.currentWalkStepIndex = 2;
      const legs = (session.payload.startPackage.itinerary as { legs: Record<string, unknown>[] })
        .legs;
      nth(legs, 0).geometry = repaired;
    });
    const itinerary = transitItineraryFixture();
    Object.assign(nth(itinerary.legs, 0), {
      geometry: { type: "LineString", coordinates: [[8.7, 50.2]] },
    });
    try {
      await context.coordinator.applyTransitRefresh(answer({ itinerary }));
      const session = await saved(context);
      const legs = (session.payload.startPackage.itinerary as { legs: Record<string, unknown>[] })
        .legs;
      expect(nth(legs, 0).geometry).toEqual(repaired);
      expect(session.payload.tickState).toMatchObject({ currentWalkStepIndex: 2, walkRevision: 1 });
    } finally {
      await context.close();
    }
  });
});

describe("NavigationCoordinator settings changes", () => {
  it("applies the patch on top of a revision committed by a writer outside the queue", async () => {
    const context = await harness();
    const { sessionId } = await running(context);
    const swap = context.repository.compareAndSwap.bind(context.repository);
    let interleaved = false;
    jest.spyOn(context.repository, "compareAndSwap").mockImplementation(async (...args) => {
      if (!interleaved) {
        interleaved = true;
        // Another writer commits progress between the read and the swap.
        const current = await context.repository.loadActive(NOW);
        if (!current) throw new Error("Missing session");
        await swap(current.sessionId, current.revision, (session) => ({
          session: { ...session, revision: session.revision + 1 },
        }));
      }
      return swap(...args);
    });

    const response = await context.coordinator.dispatch(
      cmd("settings.update", { voiceEnabled: false, keepScreenOn: false }, { sessionId }),
    );

    expect(code(response)).toBe("session.updated");
    const session = await context.repository.loadActive(NOW);
    if (session?.kind !== "ground") throw new Error("Missing session");
    expect(session.revision).toBe(4);
    expect(session.payload.startPackage.settings).toMatchObject({
      voiceEnabled: false,
      keepScreenOn: false,
    });
    expect(context.effectLog).toContain("audio.stop");
    await context.close();
  });
});

describe("NavigationCoordinator voice references", () => {
  const ANSWER = {
    signalsAlong: [400],
    signalSpans: [{ from: 0, to: 1_200 }],
    landmarkReferences: [{ stepIndex: 0, category: "fuel" as const, brand: "Aral" }],
  };

  const groundOf = async (context: Harness) => {
    const session = await context.repository.loadActive(NOW);
    if (session?.kind !== "ground") throw new Error("no ground session");
    return session;
  };

  it("asks for references when a driving session starts without them", async () => {
    const context = await harness();
    await running(context);
    const { routeId } = (await groundOf(context)).payload.startPackage;
    expect(context.referenceRequests).toEqual([routeId]);
    await context.close();
  });

  it("after a native reroute the references come from the new fetch", async () => {
    const context = await harness({ processor: createProcessors().ground });
    const { sessionId } = await running(context);
    const before = await groundOf(context);
    await context.repository.compareAndSwap(sessionId, before.revision, (session) => ({
      session: {
        ...session,
        revision: session.revision + 1,
        payload: {
          ...(session as typeof before).payload,
          reroute: { status: "pending", requestId: "reroute-1", attempts: 0 },
        },
      } as MobileNavigationSession,
      effects: [],
    }));
    await context.coordinator.applyReroute({
      requestId: "reroute-1",
      route: START_PACKAGE,
    });
    const { routeId } = (await groundOf(context)).payload.startPackage;
    expect(routeId).not.toBe(before.payload.startPackage.routeId);
    expect(context.referenceRequests).toEqual([before.payload.startPackage.routeId, routeId]);

    await context.coordinator.applyReferences({ routeId, ...ANSWER });

    const { startPackage } = (await groundOf(context)).payload;
    expect(startPackage.signalsAlong).toEqual([400]);
    expect(startPackage.signalSpans).toEqual([{ from: 0, to: 1_200 }]);
    expect(startPackage.landmarkReferences).toEqual(ANSWER.landmarkReferences);
    await context.close();
  });

  it("an answer for a replaced route is dropped", async () => {
    const context = await harness();
    await running(context);
    const before = await groundOf(context);

    await context.coordinator.applyReferences({ routeId: "old-route", ...ANSWER });

    const after = await groundOf(context);
    expect(after.revision).toBe(before.revision);
    expect(after.payload.startPackage.signalsAlong).toBeUndefined();
    await context.close();
  });
});
