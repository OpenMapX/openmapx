import type { VehicleFormFactor } from "./types/shared-mobility.js";

interface NamedVehicleType {
  name?: string;
  make?: string | null;
  model?: string | null;
}

/** Codes of bikes and scooters like "zoov03", in contrast to "Bolt 4" or "Fahrrad". */
const CODE_RE = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * What a vehicle type is called, or "" when the feed only repeats the form
 * factor ("BICYCLE") or gives a code of its own.
 */
export function vehicleTypeName(
  { name = "", make, model }: NamedVehicleType,
  formFactor: VehicleFormFactor,
): string {
  if (make && model) return model.startsWith(make) ? model : `${make} ${model}`;
  // Mobility in Switzerland writes "Economy; <description of the class>".
  const [title = ""] = name.split(";");
  const short = title.trim();
  // "e-208" is a car.
  const isCode = formFactor !== "car" && CODE_RE.test(short);
  return isCode || formFactor.startsWith(short.toLowerCase()) ? "" : short;
}
