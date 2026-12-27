const mockReal = {
  start: jest.fn(async () => {}),
  stop: jest.fn(async () => {}),
  isRunning: jest.fn(async () => false),
};
jest.mock("../location/ExpoLocationDriver", () => ({
  ExpoLocationDriver: jest.fn(() => mockReal),
}));
jest.mock("../shell/shellCopy", () => ({ deviceMobileLocale: () => "de" }));

import type { NavigationCoordinator } from "@openmapx/navigation-session";
import { createLocationDriver } from "../location/createLocationDriver";
import { profileFor } from "../location/profiles";
import type { SessionRepository } from "../storage/SessionRepository";
import { prepareAutoDrive, simulatedSessionId, stopTestDrive } from "./testDrive";

const geometry: [number, number][] = [
  [13.41, 52.52],
  [13.38, 52.52],
];
let active: { sessionId: string; status: string } | null;
const repository = { loadActive: async () => active } as unknown as SessionRepository;
const handleLocationBatch = jest.fn(async () => {});
let owner = { handleLocationBatch } as unknown as NavigationCoordinator;

/** Starts a trip as the coordinator does once the car's start has stored it. */
async function start(sessionId: string) {
  active = { sessionId, status: "active" };
  await prepareAutoDrive(geometry, sessionId, async () => owner, repository);
  await createLocationDriver().start(profileFor("driving"));
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
});
afterEach(async () => {
  await stopTestDrive();
  jest.useRealTimers();
});

it("moves the trip along its route without the real location service", async () => {
  await start("first");
  await jest.advanceTimersByTimeAsync(2000);
  expect(handleLocationBatch).toHaveBeenCalledTimes(2);
  expect(simulatedSessionId()).toBe("first");
  expect(mockReal.start).not.toHaveBeenCalled();
});

it("follows the trip to the coordinator that takes over during the drive", async () => {
  await start("first");
  await jest.advanceTimersByTimeAsync(1000);
  const before = owner;
  const takenOver = jest.fn(async () => {});
  owner = { handleLocationBatch: takenOver } as unknown as NavigationCoordinator;
  await jest.advanceTimersByTimeAsync(1000);
  owner = before;
  expect(handleLocationBatch).toHaveBeenCalledTimes(1);
  expect(takenOver).toHaveBeenCalledTimes(1);
});

it("replays the trip that takes the place of another", async () => {
  await start("first");
  await createLocationDriver().stop();
  await start("second");
  await jest.advanceTimersByTimeAsync(1000);
  expect(handleLocationBatch).toHaveBeenCalledTimes(1);
  expect(simulatedSessionId()).toBe("second");
  expect(mockReal.start).not.toHaveBeenCalled();
});

it("never gives its trip the real position, not even before the first fix", async () => {
  await start("first");
  await stopTestDrive();
  await jest.advanceTimersByTimeAsync(2000);
  expect(handleLocationBatch).not.toHaveBeenCalled();
  expect(mockReal.start).not.toHaveBeenCalled();
});

it("leaves the next trip to the real location service once its own is over", async () => {
  await start("first");
  active = { sessionId: "next", status: "active" };
  await jest.advanceTimersByTimeAsync(1000);
  expect(handleLocationBatch).not.toHaveBeenCalled();
  expect(simulatedSessionId()).toBeNull();
  await createLocationDriver().start(profileFor("driving"));
  expect(mockReal.start).toHaveBeenCalledTimes(1);
});
