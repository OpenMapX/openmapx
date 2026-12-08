/** Portable bounded candidate records; parsing creates no authority. */
import { z } from "zod";
import { COMPONENT_ID_PATTERN } from "../component-id";
import { MAX_CONFIGURATION_FIELDS_PER_SERVICE } from "../configuration-limits";
import { platformConfigurationSchema } from "../services/platform-configuration";
import { strictlyAscending } from "../utils/strictlyAscending";
import { protectedConfigurationReconcileIdsSchema } from "./configuration-handoff-records";
import { configurationReleaseSelectionSchema } from "./configuration-release-downloads";
import { coordinatorLifecycleMetadataSchema } from "./coordinator-lifecycle-records";
import { configurationSnapshotSchema, trustedConfigurationPayloadSchema } from "./trusted-config";

const revision = z.string().regex(/^cfg1_[A-Za-z0-9_-]{43}$/);
const id = z.string().regex(COMPONENT_ID_PATTERN);
const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
export const coordinatorModeSchema = z.enum(["ensure-running", "require-running"]);
export { MAX_CONFIGURATION_FIELDS_PER_SERVICE };
export const configurationSourcesInspectionSchema = z
  .strictObject({
    revisionId: revision.nullable(),
    platform: platformConfigurationSchema.optional(),
    sourceRevision: z.uuid(),
    services: z
      .array(
        z.strictObject({
          serviceId: id,
          fields: z
            .array(
              z.strictObject({
                key,
                source: z.enum(["host", "none"]),
                envVar: z
                  .string()
                  .regex(/^[A-Z_][A-Z0-9_]{0,127}$/)
                  .optional(),
              }),
            )
            .max(MAX_CONFIGURATION_FIELDS_PER_SERVICE),
        }),
      )
      .max(256),
  })
  .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= 128 * 1024);
export type ConfigurationSourcesInspection = z.infer<typeof configurationSourcesInspectionSchema>;
export const configurationHardlinksPreviewSchema = z.strictObject({
  entries: z.number().int().min(0).max(256),
  requiredServiceIds: z.array(id).max(256),
  coordinatorState: z.enum(["not_required", "running", "stopped", "disabled", "unavailable"]),
  previewDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
export type ConfigurationHardlinksPreview = z.infer<typeof configurationHardlinksPreviewSchema>;

export const platformConfigurationIntentSchema = z
  .strictObject({
    version: z.literal(1),
    sourceSnapshot: configurationSourcesInspectionSchema,
    handoffId: z.uuid(),
    previewId: z.uuid(),
    previewFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    authPolicyRevision: z.string().regex(/^[a-f0-9]{64}$/),
    sourceRevision: z.uuid(),
    expectedCurrentRevisionId: revision.nullable(),
    configuration: platformConfigurationSchema,
    affectedServiceIds: z.array(id).max(256).refine(strictlyAscending),
    reconcileServiceIds: protectedConfigurationReconcileIdsSchema.optional(),
    release: configurationReleaseSelectionSchema.optional(),
    /**
     * A converge: an apply without changes whose recreated services the agent
     * takes from their drift against the current generation, not from
     * `affectedServiceIds`, which is then empty.
     */
    converge: z.literal(true).optional(),
    expectedDesiredRowVersion: z
      .string()
      .regex(/^\d{1,10}$/)
      .nullable(),
    confirmations: z.strictObject({
      domain: z.boolean(),
      dnsTls: z.boolean(),
      oauth: z.boolean(),
      passkeys: z.boolean(),
      alternateLogin: z.boolean(),
    }),
    authorization: z
      .strictObject({
        ciphertext: z.string().min(1).max(8192),
        iv: z.string().min(1).max(64),
        tag: z.string().min(1).max(64),
        keyVersion: z.literal(1),
      })
      .optional(),
  })
  .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= 196608);
export type PlatformConfigurationIntentRecord = z.infer<typeof platformConfigurationIntentSchema>;

export const preparedConfigurationRecordSchema = z.strictObject({
  version: z.literal(1),
  candidateId: z.uuid(),
  operationKey: z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/),
  operation: z.unknown(),
  sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  expectedSourceRevision: z.uuid(),
  snapshot: configurationSnapshotSchema,
  payload: trustedConfigurationPayloadSchema,
  privateOverlay: z.unknown(),
  apiJobId: z.uuid(),
  actorId: z.string().min(1).max(256),
  parentOperationKey: z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/),
  parentFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  parentDeadlineAt: z.number().int().nonnegative().safe(),
  affectedServiceIds: z.array(id).max(256),
  apiFollowUp: z
    .enum([
      "none",
      "service-apply",
      "integration-reload",
      "coordinator-apply",
      "coordinator-update",
      "platform-apply",
    ])
    .optional(),
  privatePlatformIntent: platformConfigurationIntentSchema.optional(),
  privateCoordinatorLifecycle: coordinatorLifecycleMetadataSchema.optional(),
  privateCoordinatorSource: configurationSourcesInspectionSchema.optional(),
  // Private authenticated recovery data, counted in the existing 768KiB cell.
  // No raw process environment, backend/provider objects or new authority.
  privateIntegrationReload: z
    .strictObject({
      version: z.literal(1),
      services: z.array(z.unknown()).max(256),
      integrations: z
        .array(
          z.strictObject({
            id,
            directory: z.string().min(1).max(4096),
            manifest: z.unknown(),
            isBuiltIn: z.boolean(),
          }),
        )
        .max(256),
      values: z.record(
        id,
        z.record(
          key,
          z.strictObject({
            value: z.unknown(),
            source: z.enum(["default", "database", "extension", "vault", "config.json", "env"]),
          }),
        ),
      ),
      bindings: z.record(id, z.record(z.string().min(1).max(128), id)).optional(),
      stagedMigration: z
        .strictObject({
          version: z.literal(1),
          kind: z.enum(["migration", "credentials"]),
          previewId: z.uuid(),
          integrationIds: z.array(id).max(256),
        })
        .optional(),
    })
    .optional(),
  maintenanceId: z.uuid().nullable(),
  prepareOperationKey: z
    .string()
    .regex(/^opk1_[A-Za-z0-9_-]{16,64}$/)
    .nullable(),
  coordinatorPrerequisite: z
    .strictObject({
      stepAddress: z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/),
      operation: z.strictObject({
        kind: z.literal("service.start"),
        serviceId: z.literal("data-manager"),
        expectedConfigurationRevisionId: revision,
      }),
      root: z.strictObject({
        operationKey: z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/),
        requestedDeadlineAt: z.number().int().nonnegative().safe(),
        parent: z.strictObject({
          operationKey: z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/),
          fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
          deadlineAt: z.number().int().nonnegative().safe(),
        }),
      }),
    })
    .nullable()
    .optional(),
});
export type PreparedConfigurationRecord = z.infer<typeof preparedConfigurationRecordSchema>;
