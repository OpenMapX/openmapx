import { type CarDestinations, carDestinationsSchema } from "@openmapx/core/navigation";
import { nativeCar } from "../car/nativeCar";
import { getDatabase } from "../storage/database";
import {
  DELETE_OTHER_INSTANCE_CAR_DESTINATIONS,
  SELECT_CAR_DESTINATIONS,
  UPSERT_CAR_DESTINATIONS,
} from "../storage/sql";

// A SQLite row alone cannot authorize replay, including after process restart.
let confirmed: { instance: string; value: CarDestinations } | null = null;

let generation = 0;
let destinationWrites = Promise.resolve();

export function forgetCarDestinations() {
  generation++;
  confirmed = null;
}

export function readCarDestinations(instance: string): CarDestinations | null {
  return confirmed?.instance === instance ? confirmed.value : null;
}

/** One scope at a time: replacing the account also removes its predecessor's places. */
export async function receiveCarDestinations(
  instance: string,
  input: CarDestinations,
  preserveSaved = false,
): Promise<void> {
  const value = carDestinationsSchema.parse(input);
  const car = nativeCar();
  const revoke =
    !car ||
    readCarDestinations(instance)?.account !== value.account ||
    (!preserveSaved && !value.saved.length && !value.recent.length);
  if (revoke) {
    forgetCarDestinations();
  }
  if (!car) throw new Error("Android Auto unavailable");

  const ownerGeneration = generation;
  const requireCurrent = () => {
    if (ownerGeneration !== generation) throw new Error("Destinations superseded");
  };
  // Clear the screen immediately. Even a failed clear must wait for the prior
  // write to settle before the next SQLite operation can start.
  const clear = revoke
    ? car.destinations(JSON.stringify({ ...value, saved: [], recent: [] }))
    : undefined;
  const write = Promise.allSettled([destinationWrites, clear]).then(async ([, cleared]) => {
    if (cleared.status === "rejected") throw cleared.reason;
    const database = await getDatabase();
    if (value.account === null) value.saved = [];
    else if (preserveSaved) {
      const stored = await storedCarDestinations(instance);
      const matching = stored?.account === value.account ? stored : null;
      value.saved = matching?.saved ?? [];
      value.recent = matching?.recent ?? [];
    }
    const written = await database.runAsync(UPSERT_CAR_DESTINATIONS, [
      instance,
      JSON.stringify(value),
    ]);
    if (!written.changes) throw new Error("Destinations superseded");
    requireCurrent();
    if (!revoke || value.saved.length || value.recent.length) {
      await car.destinations(JSON.stringify(value));
      requireCurrent();
    }
    confirmed = { instance, value };
  });
  destinationWrites = write;
  return write;
}

async function storedCarDestinations(instance: string): Promise<CarDestinations | null> {
  const database = await getDatabase();
  await database.runAsync(DELETE_OTHER_INSTANCE_CAR_DESTINATIONS, [instance]);
  const row = await database.getFirstAsync<{ payload: string }>(SELECT_CAR_DESTINATIONS);
  if (!row) return null;
  try {
    return carDestinationsSchema.parse(JSON.parse(row.payload));
  } catch {
    return null;
  }
}
