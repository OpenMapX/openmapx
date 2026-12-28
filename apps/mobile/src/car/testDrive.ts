import type { NavigationCoordinator } from "@openmapx/navigation-session";
import { z } from "zod";
import { setDebugLocationDriver } from "../location/createLocationDriver";
import { profileFor } from "../location/profiles";
import type { SessionRepository } from "../storage/SessionRepository";
import { SimulatedLocationDriver } from "./SimulatedLocationDriver";

/** The trip that the last replay was installed for, until the replay is removed. */
let replayedSessionId: string | null = null;

/** The trip a simulated drive is moving, if any: it has no real position to fall back on. */
export function simulatedSessionId(): string | null {
  return replayedSessionId;
}

/** Removes the replay. Its trip does not go on with the real position. */
export async function stopTestDrive(): Promise<void> {
  replayedSessionId = null;
  await setDebugLocationDriver(null, { hostAutoDrive: true });
}

/**
 * Makes a replay of a trip's route the location driver. Its fixes go through
 * the location batch port of the coordinator that owns navigation at that
 * moment, because the phone app can be opened and closed during the drive.
 */
async function installReplay(
  geometry: readonly (readonly [number, number])[],
  sessionId: string,
  owner: () => Promise<NavigationCoordinator>,
  repository: SessionRepository,
  options: { hostAutoDrive: boolean },
): Promise<SimulatedLocationDriver> {
  replayedSessionId = sessionId;
  const replay = new SimulatedLocationDriver(geometry, async (fix) => {
    const active = await repository.loadActive(Date.now());
    if (active?.sessionId !== sessionId || active.status !== "active") {
      // The trip that took its place may have a replay of its own by now.
      if (replayedSessionId === sessionId) await stopTestDrive();
      return;
    }
    await (await owner()).handleLocationBatch({
      locations: [
        {
          timestamp: fix.timestampMs,
          coords: {
            longitude: fix.coords[0],
            latitude: fix.coords[1],
            accuracy: 5,
            speed: fix.speedMps,
          },
        },
      ],
    });
  });
  await setDebugLocationDriver(replay, options);
  return replay;
}

/** Development builds: replay the running trip from the car's Test drive action. */
export async function startTestDrive(
  owner: () => Promise<NavigationCoordinator>,
  repository: SessionRepository,
): Promise<void> {
  if (!__DEV__) return;
  const session = await repository.loadActive(Date.now());
  if (session?.kind !== "ground" || session.status !== "active") return;
  const route = z
    .object({ geometry: z.array(z.tuple([z.number(), z.number()])) })
    .safeParse(session.payload.startPackage.route);
  if (!route.success) return;
  const replay = await installReplay(route.data.geometry, session.sessionId, owner, repository, {
    hostAutoDrive: false,
  });
  // The trip is already under way, so nothing else starts its driver.
  await replay.start(profileFor("driving"));
}

/**
 * Android Auto's test-drive mode (`onAutoDriveEnabled`, NF-7): the trip about to start
 * drives itself along `geometry`. Installed right before the coordinator starts the
 * trip's location, so it starts the replay instead of the real location service.
 */
export async function prepareAutoDrive(
  geometry: readonly (readonly [number, number])[],
  sessionId: string,
  owner: () => Promise<NavigationCoordinator>,
  repository: SessionRepository,
): Promise<void> {
  await installReplay(geometry, sessionId, owner, repository, { hostAutoDrive: true });
}
