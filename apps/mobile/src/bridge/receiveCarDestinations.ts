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
  if (!car) {
    confirmed = null;
    throw new Error("Android Auto unavailable");
  }
  if (
    readCarDestinations(instance)?.account !== value.account ||
    (!preserveSaved && !value.saved.length && !value.recent.length)
  ) {
    confirmed = null;
    await car.destinations(JSON.stringify({ ...value, saved: [], recent: [] }));
  }
  const database = await getDatabase();
  if (value.account === null) value.saved = [];
  else if (preserveSaved) {
    const stored = await storedCarDestinations(instance);
    const matching = stored?.account === value.account ? stored : null;
    value.saved = matching?.saved ?? [];
    value.recent = matching?.recent ?? [];
  }
  await database.runAsync(UPSERT_CAR_DESTINATIONS, [instance, JSON.stringify(value)]);
  await car.destinations(JSON.stringify(value));
  confirmed = { instance, value };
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
