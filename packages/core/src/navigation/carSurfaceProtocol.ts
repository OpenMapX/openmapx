import { parseGeometryContributors } from "@openmapx/mobility-core/geometry-contributors";
import { z } from "zod";
import {
  contributorSchema,
  enforceAggregateBounds,
  fieldContributorSchema,
  geometryContributorSchema,
  lngLatSchema,
  MAX_MESSAGE_BYTES,
  MAX_TOTAL_COORDINATES,
  nativeToWebSchema,
  type ParseResult,
  parseMobileBridgeMessage,
} from "./mobileProtocol";

const distance = z.number().finite().min(0).max(32768);
const insets = z
  .object({ top: distance, right: distance, bottom: distance, left: distance })
  .strict();
const base = { v: z.literal(1) };
const scalar = z.number().finite().min(-100000).max(100000);
export const carCameraSchema = z.discriminatedUnion("action", [
  z
    .object({
      ...base,
      type: z.literal("car-camera"),
      action: z.literal("pan"),
      dx: scalar,
      dy: scalar,
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("car-camera"),
      action: z.literal("zoom"),
      factor: z.number().finite().positive().max(100),
      x: distance.optional(),
      y: distance.optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("car-camera"),
      action: z.literal("fling"),
      vx: scalar,
      vy: scalar,
    })
    .strict(),
  z.object({ ...base, type: z.literal("car-camera"), action: z.literal("recenter") }).strict(),
  z.object({ ...base, type: z.literal("car-camera"), action: z.literal("overview") }).strict(),
]);
/** The car's position while no trip runs; a trip's snapshots carry their own. */
export const carPositionSchema = z
  .object({
    ...base,
    type: z.literal("car-position"),
    lng: z.number().finite().min(-180).max(180),
    lat: z.number().finite().min(-90).max(90),
    accuracy: z.number().finite().min(0).max(10000),
    bearing: z.number().finite().min(0).max(360).optional(),
    speedMps: z.number().finite().min(0).max(200).optional(),
  })
  .strict();
export const carViewportSchema = z
  .object({
    ...base,
    type: z.literal("car-viewport"),
    width: distance.positive(),
    height: distance.positive(),
    stable: insets,
    visible: insets,
    dark: z.boolean(),
  })
  .strict()
  .refine((v) =>
    [v.stable, v.visible].every((i) => i.left + i.right < v.width && i.top + i.bottom < v.height),
  );
const planId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const selected = z.number().int().min(0).max(8);
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const probe = {
  ...base,
  documentGeneration: revision,
  probeId: revision,
  planId,
  selected,
  viewportRevision: revision,
};

const candidate = z
  .object({
    coordinates: z.array(lngLatSchema).min(2).max(MAX_TOTAL_COORDINATES),
    contributors: contributorSchema.optional(),
    fieldContributors: fieldContributorSchema.optional(),
    geometryContributors: geometryContributorSchema.optional(),
  })
  .strict()
  .refine((route) => {
    // Never fill unowned edges from a coarser receipt. An explicit [] on a
    // covered edge (or the entire geometry field) is authoritative.
    if (route.geometryContributors === undefined)
      return route.fieldContributors === undefined
        ? route.contributors !== undefined
        : route.fieldContributors.geometry !== undefined;
    const spans = parseGeometryContributors(route.geometryContributors, route.coordinates.length);
    return (
      spans?.at(-1)?.endIndex === route.coordinates.length - 1 &&
      spans.every((span, i) => span.startIndex === (spans[i - 1]?.endIndex ?? 0))
    );
  });
export const carPreviewSchema = z.union([
  z.object({ ...base, type: z.literal("car-preview"), routes: z.tuple([]) }).strict(),
  z
    .object({
      ...base,
      type: z.literal("car-preview"),
      planId,
      selected,
      routes: z.array(candidate).min(1).max(9),
    })
    .strict()
    .refine(
      (v) =>
        v.selected < v.routes.length &&
        v.routes.reduce((sum, r) => sum + r.coordinates.length, 0) <= MAX_TOTAL_COORDINATES,
    ),
]);
export const carNativeToWebSchema = z.union([
  z
    .object({
      ...base,
      type: z.literal("car-hello"),
      locale: z.enum(["en", "de"]),
      units: z.enum(["metric", "imperial"]),
      dark: z.boolean(),
    })
    .strict(),
  carViewportSchema,
  z
    .object({
      ...base,
      type: z.literal("car-snapshot"),
      message: nativeToWebSchema.refine(
        (m) => m.type === "snapshot.update" || m.type === "session.stopped",
      ),
    })
    .strict(),
  carPreviewSchema,
  z.object({ ...probe, type: z.literal("car-credit-probe") }).strict(),
  carCameraSchema,
  carPositionSchema,
]);
export const carWebToNativeSchema = z.discriminatedUnion("type", [
  z
    .object({ ...base, type: z.literal("car-ready"), previewCredits: z.literal(true).optional() })
    .strict(),
  z
    .object({
      ...probe,
      type: z.literal("car-credit-status"),
      creditRevision: revision,
      fits: z.boolean(),
    })
    .strict(),
  z.object({ ...probe, type: z.literal("car-credit-changed"), creditRevision: revision }).strict(),
  z.object({ ...base, type: z.literal("car-map-state"), following: z.boolean() }).strict(),
  z
    .object({
      ...base,
      type: z.literal("car-error"),
      code: z
        .string()
        .min(1)
        .max(128)
        .regex(/^[a-z0-9-]+$/),
    })
    .strict(),
]);
export const carSurfaceMessageSchema = z.union([carNativeToWebSchema, carWebToNativeSchema]);
export type CarNativeToWebMessage = z.infer<typeof carNativeToWebSchema>;
export type CarWebToNativeMessage = z.infer<typeof carWebToNativeSchema>;
export type CarSurfaceMessage = z.infer<typeof carSurfaceMessageSchema>;
export type CarViewport = z.infer<typeof carViewportSchema>;
export type CarCamera = z.infer<typeof carCameraSchema>;
export type CarPreview = z.infer<typeof carPreviewSchema>;
export type CarPosition = z.infer<typeof carPositionSchema>;

export function parseCarSurfaceMessage(raw: string): ParseResult<CarSurfaceMessage> {
  if (typeof raw !== "string") return { ok: false, error: { code: "invalid-message" } };
  if (new TextEncoder().encode(raw).byteLength > MAX_MESSAGE_BYTES)
    return { ok: false, error: { code: "payload-too-large" } };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, error: { code: "invalid-json" } };
  }
  const parsed = carSurfaceMessageSchema.safeParse(value);
  if (!parsed.success) return { ok: false, error: { code: "invalid-message" } };
  if (raw.length > 4096 && carWebToNativeSchema.safeParse(parsed.data).success)
    return { ok: false, error: { code: "payload-too-large" } };
  if (parsed.data.type === "car-snapshot") {
    const nested = parseMobileBridgeMessage(JSON.stringify(parsed.data.message));
    if (!nested.ok) return nested;
  }
  return enforceAggregateBounds(parsed.data);
}
