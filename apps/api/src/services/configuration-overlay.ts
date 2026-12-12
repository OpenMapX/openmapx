import { COMPONENT_ID_PATTERN } from "@openmapx/core/component-id";
import { coordinatorModeSchema, trustedConfigurationPayloadSchema } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { z } from "zod";

export type PlatformConfigurationPatch = Omit<coreServices.PlatformConfiguration, "version">;
export const componentIdSchema = z.string().regex(COMPONENT_ID_PATTERN);
const key = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
  .refine((key) => !key.includes("..") && !["__proto__", "prototype", "constructor"].includes(key));
const config = trustedConfigurationPayloadSchema.shape.serviceConfigs.element.shape.values;
const ordinary = {
  set: config,
  unset: z.array(key).max(coreServices.MAX_CONFIGURATION_FIELDS_PER_SERVICE),
};
const secretSet = {
  key,
  action: z.literal("set"),
  value: z
    .string()
    .max(65536)
    .refine((value) => value.isWellFormed()),
};
const secretDelete = { key, action: z.literal("delete") };
const overlaySchema = z.strictObject({
  purpose: z.enum([
    "render",
    "selection",
    "service-config",
    "service-secret",
    "integration-config",
    "integration-secret",
    "integration-binding",
    "migration",
    "platform",
    "transit-credentials",
  ]),
  coordinatorMode: coordinatorModeSchema,
  changes: z
    .array(
      z.union([
        z.strictObject({
          kind: z.literal("service-config"),
          serviceId: componentIdSchema,
          ...ordinary,
        }),
        z.strictObject({
          kind: z.literal("integration-config"),
          integrationId: componentIdSchema,
          ...ordinary,
        }),
        z.strictObject({
          kind: z.literal("service-secret"),
          serviceId: componentIdSchema,
          ...secretSet,
        }),
        z.strictObject({
          kind: z.literal("service-secret"),
          serviceId: componentIdSchema,
          ...secretDelete,
        }),
        z.strictObject({
          kind: z.literal("integration-secret"),
          integrationId: componentIdSchema,
          ...secretSet,
          expectedRevision: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        }),
        z.strictObject({
          kind: z.literal("integration-secret"),
          integrationId: componentIdSchema,
          ...secretDelete,
          expectedRevision: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        }),
        z.strictObject({
          kind: z.literal("integration-binding"),
          integrationId: componentIdSchema,
          capability: z.string().min(1).max(128),
          serviceId: componentIdSchema.nullable(),
          expectedServiceId: componentIdSchema.nullable(),
          expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
          nextVersion: z.uuid(),
          desiredRevision: z.string().regex(/^[a-f0-9]{64}$/),
        }),
        z.strictObject({
          kind: z.literal("selection"),
          selectedRoots: z.array(componentIdSchema).max(256),
          defaultSelection: z.literal(true).optional(),
        }),
        z.strictObject({
          kind: z.literal("platform"),
          patch: coreServices.platformConfigurationSchema.omit({ version: true }),
        }),
      ]),
    )
    .max(512),
});
export type Overlay = z.infer<typeof overlaySchema>;
export type ProspectiveConfigurationOverlay = Omit<Overlay, "changes"> & {
  changes: (
    | Exclude<Overlay["changes"][number], { kind: "platform" }>
    | { kind: "platform"; patch: PlatformConfigurationPatch }
  )[];
};

/** Structural invariants shared by fresh writes and sealed candidate recovery.
 * Authorization still belongs to the current writer and its participant. */
function assertOverlayShape(overlay: Overlay): void {
  const fields = new Set<string>();
  for (const change of overlay.changes) {
    if (change.kind === "platform") continue;
    const target =
      "serviceId" in change
        ? change.serviceId
        : "integrationId" in change
          ? change.integrationId
          : "selection";
    const keys =
      change.kind === "integration-binding"
        ? [change.capability]
        : "set" in change
          ? [...Object.keys(change.set), ...change.unset]
          : "key" in change
            ? [change.key]
            : ["selection"];
    for (const key of keys) {
      const identity = `${change.kind.startsWith("integration") ? "integration" : "service"}:${target}:${key}`;
      if (fields.has(identity)) throw Error("Conflicting configuration overlay");
      fields.add(identity);
    }
  }
  const serviceIds = new Set(
    overlay.changes.flatMap((change) =>
      change.kind !== "integration-binding" && "serviceId" in change && change.serviceId
        ? [change.serviceId]
        : [],
    ),
  );
  const integrationIds = new Set(
    overlay.changes.flatMap((change) => ("integrationId" in change ? [change.integrationId] : [])),
  );
  if (
    (overlay.purpose === "render" && overlay.changes.length) ||
    (overlay.purpose === "selection" &&
      (overlay.changes.length !== 1 || overlay.changes[0]?.kind !== "selection")) ||
    (["service-config", "service-secret", "transit-credentials"].includes(overlay.purpose) &&
      (serviceIds.size !== 1 || integrationIds.size > 0)) ||
    (["integration-config", "integration-secret", "integration-binding"].includes(
      overlay.purpose,
    ) &&
      (integrationIds.size !== 1 || serviceIds.size > 0))
  )
    throw Error("Configuration purpose conflicts with overlay");
  const permitted = {
    "service-config": "service-config",
    "service-secret": "service-secret",
    "integration-config": "integration-config",
    "integration-secret": "integration-secret",
    "integration-binding": "integration-binding",
    "transit-credentials": "service-secret",
    selection: "selection",
    platform: "platform",
  } as const;
  const kind = permitted[overlay.purpose as keyof typeof permitted];
  if (overlay.purpose === "platform" && overlay.changes.length !== 1)
    throw Error("Single fixed platform intent required");
  if (kind && overlay.changes.some((change) => change.kind !== kind))
    throw Error("Configuration purpose conflicts with overlay");
}

export function parseOverlay(value: unknown): Overlay {
  const overlay = overlaySchema.parse(value);
  assertOverlayShape(overlay);
  return overlay;
}
