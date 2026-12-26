import { createProcessors, SerialExecutor, type TripCore } from "@openmapx/navigation-session";
import { type Database, getDatabase } from "../storage/database";
import { SessionRepository } from "../storage/SessionRepository";

/** Choosing the server and every command and location batch of its trip share this queue. */
export const navigationExecutor = new SerialExecutor();

/**
 * One durable trip per process, whichever composition works on it.
 *
 * The visible app, the car runtime and the headless task each compose a host of
 * their own over this repository, so whichever starts first cannot capture the
 * others' bridge, location driver or alerts. They share one connection and one
 * queue, which is what makes the compare-and-swap between them meaningful.
 */
export interface AppTripCore extends TripCore {
  repository: SessionRepository;
}

let shared: Promise<AppTripCore & { database: Database }> | null = null;

/** `openStorage` opens the durable store for the first composition in the process. */
export async function getTripCore(
  instance: string,
  openStorage: () => Promise<Database> = getDatabase,
): Promise<AppTripCore> {
  shared ??= (async () => {
    const database = await openStorage();
    return {
      database,
      repository: new SessionRepository(database, instance),
      processors: createProcessors(),
      executor: navigationExecutor,
    };
  })().catch((error) => {
    shared = null;
    throw error;
  });
  const core = await shared;
  // Keep the connection and executor across switches. Never rebind a repository
  // already held by a previous shell or in-flight work.
  if (core.repository.instance !== instance)
    core.repository = new SessionRepository(core.database, instance);
  return { repository: core.repository, processors: core.processors, executor: core.executor };
}

/** Test seam: drops the memoised durable authority so a suite can supply its own. */
export function resetTripCore(): void {
  shared = null;
}
