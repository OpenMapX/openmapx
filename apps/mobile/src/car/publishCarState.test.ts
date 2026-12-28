import type { SessionRepository } from "../storage/SessionRepository";
import { nativeCar } from "./nativeCar";
import { publishCarState } from "./publishCarState";

jest.mock("./nativeCar", () => ({ nativeCar: jest.fn() }));

import { groundSessionFixture } from "@openmapx/navigation-session/testing";

it("publishes without a phone, drops stale revisions, coalesces and clears on termination", async () => {
  jest.useFakeTimers();
  const publish = jest.fn(async (_json: string) => {});
  const published = (index: number) => {
    const call = publish.mock.calls[index];
    if (!call) throw new Error(`nothing was published at call ${index}`);
    return JSON.parse(call[0]);
  };
  (nativeCar as jest.Mock).mockReturnValue({ publish });
  let session: object | null = {
    ...groundSessionFixture(),
    kind: "ground",
    status: "active",
    sessionId: "s",
    revision: 3,
    locale: "en",
    units: "metric",
  };
  const repository = {
    instance: "https://a.example",
    ownsDeviceWork: async () => true,
    loadActive: async () => session,
    readTerminalAck: async () => ({ finalRevision: 4, finalStatus: "arrived" }),
  } as unknown as SessionRepository;
  await publishCarState(repository, 1000, true);
  expect(published(0).origin).toBe(repository.instance);
  expect(published(0).message.payload.snapshot.revision).toBe(3);
  session = { ...session, revision: 2 };
  await publishCarState(repository, 1100, true);
  expect(publish).toHaveBeenCalledTimes(1);
  session = { ...session, revision: 4 };
  await publishCarState(repository, 1200);
  expect(publish).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1000);
  expect(publish).toHaveBeenCalledTimes(2);
  expect(published(1).message.payload.snapshot.type).toBe("progress");
  session = null;
  await publishCarState(repository, 3000, true);
  expect(published(2)).toMatchObject({
    origin: repository.instance,
    projection: null,
    message: { type: "session.stopped", payload: { finalStatus: "arrived", revision: 4 } },
  });
  jest.useRealTimers();
});

it("includes stays ahead in the car arrival on full and progress updates", async () => {
  const publish = jest.fn(async (_json: string) => {});
  (nativeCar as jest.Mock).mockReturnValue({ publish });
  const session = groundSessionFixture({ status: "active" });
  const repository = {
    instance: "https://arrival.example",
    loadActive: async () => session,
  } as unknown as SessionRepository;
  const pkg = session.payload.startPackage;
  pkg.destinationWaypoints = [
    [8.68, 50.11],
    [8.685, 50.115],
    [8.69, 50.12],
  ];
  pkg.journey = {
    version: 2,
    mode: "driving",
    waypoints: pkg.destinationWaypoints.map(([lng, lat]) => ({ lng, lat })),
    schedules: [null, { dwellSeconds: 1500 }, null],
  };
  const start = session.startedAtMs;
  const driveEnds = start + 300_000;
  const update = async (seconds: number, alongMeters: number) => {
    session.revision++;
    session.payload.progress = {
      alongMeters,
      distanceRemaining: 1200 - alongMeters,
      durationRemaining: 300 - seconds,
      currentStepIndex: 0,
      distanceToNextManeuver: 1200 - alongMeters,
      etaEpochMs: driveEnds,
    };
    await publishCarState(repository, start + seconds * 1000);
    return JSON.parse(publish.mock.calls.at(-1)?.[0] ?? "{}");
  };
  expect(await update(0, 0)).toMatchObject({
    message: { payload: { snapshot: { type: "full" } } },
    projection: { etaMs: driveEnds + 1_500_000, remainingSeconds: 300, maneuverEtaMs: driveEnds },
  });
  expect(await update(30, 120)).toMatchObject({
    message: { payload: { snapshot: { type: "progress" } } },
    projection: { etaMs: driveEnds + 1_500_000, remainingSeconds: 270 },
  });
  expect((await update(250, 1000)).projection).toMatchObject({
    etaMs: driveEnds,
    remainingSeconds: 50,
  });
  session.payload.startPackage = {
    ...pkg,
    routeId: "replacement",
    journey: { ...pkg.journey, schedules: [null, { dwellSeconds: 600 }, null] },
  };
  expect((await update(260, 0)).projection.etaMs).toBe(driveEnds + 600_000);
});

it("publishes a full snapshot for another route on the same line", async () => {
  const publish = jest.fn(async (_json: string) => {});
  (nativeCar as jest.Mock).mockReturnValue({ publish });
  const session = groundSessionFixture();
  const repository = {
    instance: "https://credits.example",
    loadActive: async () => ({ ...session, kind: "ground", status: "active" }),
  } as unknown as SessionRepository;
  await publishCarState(repository, 1000, true);
  session.revision++;
  session.payload.startPackage.routeId = "replacement";
  session.payload.startPackage.route.fieldContributors = {
    geometry: [{ sourceId: "r", name: "Replacement" }],
  };
  await publishCarState(repository, 3000);
  expect(JSON.parse(publish.mock.calls[1]?.[0] ?? "{}").message.payload.snapshot).toMatchObject({
    type: "full",
    route: { fieldContributors: { geometry: [{ name: "Replacement" }] } },
  });
});

it("updates the car limit receipt when equal limits switch from a segment to live data to a step", async () => {
  const publish = jest.fn(async (_json: string) => {});
  (nativeCar as jest.Mock).mockReturnValue({ publish });
  const session = groundSessionFixture({ status: "active" });
  const repository = {
    instance: "https://limit.example",
    loadActive: async () => session,
  } as unknown as SessionRepository;
  const source = (name: string) => [
    {
      sourceId: name,
      name,
      licensing: {
        version: 1 as const,
        bindings: [
          {
            scope: "data" as const,
            subject: "Routes",
            license: { kind: "spdx" as const, expression: "CC0-1.0" },
          },
        ],
      },
    },
  ];
  const pkg = session.payload.startPackage;
  pkg.route.fieldContributors = {
    "segmentSpeedLimits.0": source("segment"),
  };
  pkg.route.segmentSpeedLimits = [50];
  pkg.speedLimits = [50];
  Object.assign(pkg.route.steps[0] ?? {}, {
    speedLimit: 50,
    fieldContributors: { speedLimit: source("step") },
  });
  session.payload.progress = { currentStepIndex: 0, segmentIndex: 0 };
  session.payload.currentSpeedLimit = 50;
  for (const [i, name] of ["segment", "step"].entries()) {
    // The stored trip hands out its route frozen.
    pkg.route = Object.freeze({
      ...pkg.route,
      ...(i === 1 && { segmentSpeedLimits: [null] }),
    });
    session.revision++;
    await publishCarState(repository, (i + 1) * 2000);
    expect(JSON.parse(publish.mock.calls[i]?.[0] ?? "{}").message.payload.snapshot).toMatchObject({
      type: "full",
      route: { carSpeedLimitContributors: source(name) },
    });
  }
});

it.each([true, false])(
  "publishes the committed replacement or the terminal state, started=%s",
  async (started) => {
    const publish = jest.fn(async (_json: string) => {});
    (nativeCar as jest.Mock).mockReturnValue({ publish });
    let session: ReturnType<typeof groundSessionFixture> | null = groundSessionFixture({
      sessionId: "old",
      status: "active",
    });
    const repository = {
      instance: "https://swap.example",
      loadActive: async () => session,
      ownsDeviceWork: async () => true,
      readTerminalAck: async () => ({ finalStatus: "stopped", finalRevision: 2 }),
    } as unknown as SessionRepository;
    await publishCarState(repository, 1000, true);
    session = started ? groundSessionFixture({ sessionId: "new", status: "active" }) : null;
    await publishCarState(repository, 2000, true);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(JSON.parse(publish.mock.calls[1]?.[0] ?? "{}").message).toMatchObject(
      started
        ? { type: "snapshot.update", sessionId: "new" }
        : { type: "session.stopped", payload: { sessionId: "old" } },
    );
  },
);
