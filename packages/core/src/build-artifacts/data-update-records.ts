/** Frozen Full Update graph data. Constructors issue no authority. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { executionRefSchema } from "../ops/execution-ref";
import {
  normalizeDataExecutionInput,
  ordinaryDataExecutionInputSchema,
} from "../services/data-manager/contracts/executions";
import { controlDigest } from "./control-records";

const regionIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/);
const countryCodeSchema = z.string().regex(/^[A-Z]{2,3}$/);
/** Only the host CLI retains these roots to bind its Data Manager children. */
export const hostDataCommandSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("data.downloadOsm"), regionId: regionIdSchema.optional() }),
  z.strictObject({ kind: z.literal("data.downloadFonts") }),
  z.strictObject({
    kind: z.literal("data.update"),
    regionId: regionIdSchema.optional(),
    countryCodes: z.array(countryCodeSchema).max(64).optional(),
    failFast: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal("data.convertOverpass"), regionId: regionIdSchema.optional() }),
  z.strictObject({ kind: z.literal("data.overtureSync"), regionId: regionIdSchema }),
  z.strictObject({ kind: z.literal("data.overturePull"), regionId: regionIdSchema }),
  z.strictObject({ kind: z.literal("data.overtureIngest"), regionId: regionIdSchema }),
  z.strictObject({ kind: z.literal("data.overtureExtract"), regionId: regionIdSchema }),
  z.strictObject({
    kind: z.literal("data.overtureConflate"),
    regionId: regionIdSchema,
    restart: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal("data.searchIndexBuild"), regionId: regionIdSchema }),
  z.strictObject({ kind: z.literal("data.notablePlacesBuild") }),
]);
export type HostDataCommand = z.infer<typeof hostDataCommandSchema>;
export const hostDataCommandFingerprint = (command: HostDataCommand) =>
  controlDigest(hostDataCommandSchema.parse(command));

import { controlChildOperationKey, controlChildReservationSchema } from "./lease-store";
export const dataUpdatePlanSchema = z.strictObject({
  version: z.literal(1),
  parent: executionRefSchema,
  operation: hostDataCommandSchema,
  region: z.string().min(1).max(256),
  countries: z.array(z.string().regex(/^[A-Z]{2,3}$/)).max(256),
  domain: z.string().min(1).max(253),
  revisionId: z.string().regex(/^cfg1_[A-Za-z0-9_-]{43}$/),
  sourcesDigest: z.string().regex(/^[a-f0-9]{64}$/),
  finalRevisionId: z.string().regex(/^cfg1_[A-Za-z0-9_-]{43}$/),
  dataChildren: z.array(controlChildReservationSchema).length(3),
});
export type DataUpdatePlan = z.infer<typeof dataUpdatePlanSchema>;
export function dataUpdateAddress(key: string, purpose: string) {
  const b = createHash("sha256")
    .update(`openmapx-data-update-v1\0${key}\0${purpose}`)
    .digest()
    .subarray(0, 16);
  b[6] = (b.readUInt8(6) & 15) | 64;
  b[8] = (b.readUInt8(8) & 63) | 128;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
export function createDataUpdatePlan(
  options: Pick<
    DataUpdatePlan,
    "parent" | "operation" | "region" | "countries" | "domain" | "revisionId" | "sourcesDigest"
  > & { serviceIds: readonly string[] },
): DataUpdatePlan {
  if (options.operation.kind !== "data.update") throw Error("Full Update operation required");
  const targets = [...options.serviceIds].sort(),
    root = options.parent;
  const inputs = [
    { phase: "osm" as const, input: { kind: "download-osm", region: options.region } },
    { phase: "transit" as const, input: { kind: "transit-sync", countries: options.countries } },
    { phase: "fonts" as const, input: { kind: "download-fonts" } },
  ];
  const dataChildren = inputs.map(({ phase, input }, ordinal) =>
    controlChildReservationSchema.parse({
      version: 1,
      phase,
      ordinal,
      kind: input.kind,
      recipient: "data-manager",
      serviceIds: targets,
      operationFingerprint: controlDigest(
        normalizeDataExecutionInput(ordinaryDataExecutionInputSchema.parse(input)),
      ),
      execution: {
        executor: "data-manager",
        principal: "host-cli",
        executionId: dataUpdateAddress(root.operationKey, phase),
        operationKey: controlChildOperationKey(root.operationKey, phase, ordinal),
      },
    }),
  );
  const finalRevisionId = `cfg1_${createHash("sha256").update(`openmapx-data-update-generation-v1\0${root.operationKey}`).digest("base64url")}`;
  const { serviceIds: _targets, ...body } = options;
  const plan = dataUpdatePlanSchema.parse({
    ...body,
    version: 1,
    dataChildren,
    finalRevisionId,
  });
  if (Buffer.byteLength(JSON.stringify(plan)) > 48 * 1024)
    throw Error("Full Update plan exceeds capacity");
  return plan;
}
