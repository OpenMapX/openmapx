import z from "zod/v4";
import { CONNECTOR_STANDARDS, type EvVehicleSpec } from "../../../types/ev";
import { VEHICLE_KINDS, VEHICLE_POWERTRAINS } from "../../../vehicles/types";
import { MAX_VEHICLE_FUEL_L_PER_100KM, MAX_VEHICLE_NAME_LENGTH } from "../../../vehicles/validate";

const id = z.uuid();
const timestamp = z.iso.datetime({ offset: true });
const evFields = {
  batteryKwh: z.number().positive(),
  baseWhPerKm: z.number().positive(),
  massTonnes: z.number().positive(),
  maxDcKw: z.number().positive(),
  maxAcKw: z.number().nonnegative(),
  vehicleTaperSocPct: z.number().positive(),
  connectors: z.array(z.enum(CONNECTOR_STANDARDS)).min(1).max(CONNECTOR_STANDARDS.length),
};
export const garageEvSpecSchema = z.strictObject(evFields) satisfies z.ZodType<EvVehicleSpec>;
const vehicleFields = {
  name: z.string().min(1).max(MAX_VEHICLE_NAME_LENGTH),
  kind: z.enum(VEHICLE_KINDS),
  powertrain: z.enum(VEHICLE_POWERTRAINS),
  isDefault: z.boolean(),
  presetId: z.string().nullable(),
  ev: garageEvSpecSchema.nullable(),
  fuelConsumptionLPer100Km: z.number().positive().max(MAX_VEHICLE_FUEL_L_PER_100KM).nullable(),
};
export const garageVehicleCreatedSchema = z.strictObject({ id, ...vehicleFields });
export const garageVehicleSchema = garageVehicleCreatedSchema.extend({
  createdAt: timestamp,
  updatedAt: timestamp,
});
// Structural request validation precedes the existing domain normalizers. Optional
// fields have no schema defaults: PATCH must preserve omitted intent when merged.
export const garageCreateVehicleSchema = z.strictObject({
  name: z.string(),
  kind: vehicleFields.kind,
  powertrain: vehicleFields.powertrain,
  isDefault: z.boolean().optional(),
  presetId: z.string().nullable().optional(),
  ev: z
    .strictObject({
      ...evFields,
      massTonnes: evFields.massTonnes.optional(),
      maxAcKw: evFields.maxAcKw.optional(),
      vehicleTaperSocPct: evFields.vehicleTaperSocPct.optional(),
    })
    .nullable()
    .optional(),
  fuelConsumptionLPer100Km: vehicleFields.fuelConsumptionLPer100Km.optional(),
});
export const garageUpdateVehicleSchema = garageCreateVehicleSchema.partial();
export const garageIdParamsSchema = z.object({ id });
export const garageOkSchema = z.strictObject({ ok: z.literal(true) });
/** Machine-readable reasons a vehicle write conflicts with the stored garage. */
export const GARAGE_CONFLICT_CODES = ["VEHICLE_LIMIT", "VEHICLE_NAME_TAKEN"] as const;
export type GarageConflictCode = (typeof GARAGE_CONFLICT_CODES)[number];
export const garageConflictSchema = z.strictObject({
  error: z.string(),
  code: z.enum(GARAGE_CONFLICT_CODES),
});
export const garageVehiclesSchema = z.strictObject({ vehicles: z.array(garageVehicleSchema) });
export const garageNoStoreHeadersSchema = z.object({ "cache-control": z.literal("no-store") });

export type PersonalVehicle = z.infer<typeof garageVehicleSchema>;
export type VehicleCreated = z.infer<typeof garageVehicleCreatedSchema>;
export type CreateVehicleInput = z.infer<typeof garageCreateVehicleSchema>;
export type UpdateVehicleInput = z.infer<typeof garageUpdateVehicleSchema>;
