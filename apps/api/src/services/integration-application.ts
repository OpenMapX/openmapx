/**
 * Capability bindings belong to the application, like the other integration
 * settings: integration-settings-application.ts stages, saves and observes a
 * binding change without a host operation. This module holds what is specific
 * to bindings: what a change is validated against, the rows it writes with its
 * receipt, and the providers the saved binding should resolve to.
 */
import { createHash, randomUUID } from "node:crypto";
import type { IntegrationApplyReceipt } from "@openmapx/core/api-contracts";
import { COMPONENT_ID_PATTERN } from "@openmapx/core/component-id";
import { canonicalJson } from "@openmapx/core/ops";
import { isPlatformOrderedCapability } from "@openmapx/core/utils/platform-endpoints";
import { and, eq, sql } from "drizzle-orm";
import z from "zod/v4";
import {
  capabilityBinding,
  integrationApplicationReceipt,
  integrationBindingRevision,
} from "../db/schema";
import type {
  AdministrativeConfigurationReadContext,
  ConfigurationWriteTransaction,
} from "./administrative-configuration-writer";
import { type Overlay, parseOverlay } from "./configuration-overlay";
import { ownerExtensionOf } from "./extension-component-ownership";
import {
  bindingContentRevision,
  capturedBindingState,
  readBindingState,
} from "./integration-binding-state";
import { resolveRequiresForIntegration } from "./service-registry";

export const integrationBindingInputSchema = z.strictObject({
  integrationId: z.string().regex(COMPONENT_ID_PATTERN),
  capability: z
    .string()
    .min(1)
    .max(128)
    .refine((value) => !["__proto__", "constructor", "prototype"].includes(value)),
  serviceId: z.string().min(1).max(64).nullable(),
  expectedServiceId: z.string().min(1).max(64).nullable(),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
});
export type IntegrationBindingInput = z.infer<typeof integrationBindingInputSchema>;
export class IntegrationBindingConflict extends Error {
  constructor(readonly code = "BINDING_VERSION_CONFLICT") {
    super(code);
  }
}

const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
type Read = AdministrativeConfigurationReadContext;
type BindingChange = Extract<Overlay["changes"][number], { kind: "integration-binding" }>;

/** A binding change validated against one read, ready to stage and save. */
export interface PreparedBinding {
  readonly input: IntegrationBindingInput;
  readonly change: BindingChange;
  readonly overlay: Overlay;
  readonly before: ReturnType<typeof capturedBindingState>;
  readonly integrationEnabled: boolean;
}

/**
 * Refuses a capability the integration does not declare, a service that is
 * disabled or does not provide it, a platform-ordered capability (it can only
 * be unbound) and a binding that changed since the administrator read it.
 */
export function prepareBindingChange(read: Read, raw: unknown): PreparedBinding {
  const input = integrationBindingInputSchema.parse(raw);
  if (input.serviceId !== null && isPlatformOrderedCapability(input.capability))
    throw new IntegrationBindingConflict("BINDING_PLATFORM_ORDERED");
  const integration = read.integrations.find((item) => item.id === input.integrationId);
  const requirement = integration?.manifest.requires?.find(
    (item) => item.capability === input.capability,
  );
  if (!integration || !requirement)
    throw new IntegrationBindingConflict("BINDING_CAPABILITY_NOT_DECLARED");
  if (
    input.serviceId &&
    resolveRequiresForIntegration({
      manifestId: input.integrationId,
      requires: [requirement],
      loadedServices: [...read.services],
      bindings: new Map([[input.capability, input.serviceId]]),
    }).get(input.capability)?.serviceId !== input.serviceId
  )
    throw new IntegrationBindingConflict("BINDING_SERVICE_UNAVAILABLE");
  const before = capturedBindingState(read, input.integrationId);
  if (
    (before.bindings[input.capability] ?? null) !== input.expectedServiceId ||
    before.revision !== input.expectedRevision
  )
    throw new IntegrationBindingConflict();
  const next = { ...before.bindings };
  if (input.serviceId) next[input.capability] = input.serviceId;
  else delete next[input.capability];
  const change: BindingChange = {
    kind: "integration-binding",
    ...input,
    nextVersion: randomUUID(),
    desiredRevision: bindingContentRevision(input.integrationId, next),
  };
  const overlay = parseOverlay({
    purpose: "integration-binding",
    coordinatorMode: "ensure-running",
    changes: [change],
  });
  return Object.freeze({
    input,
    change,
    overlay,
    before,
    integrationEnabled: integration.enabled,
  });
}

/** Name a stale binding revision before the wider configuration conflict. */
export function assertBindingSource(read: Read, prepared: PreparedBinding): void {
  if (
    capturedBindingState(read, prepared.input.integrationId).revision !== prepared.before.revision
  )
    throw new IntegrationBindingConflict();
}

export function bindingAuditDetails(
  input: Omit<IntegrationBindingInput, "integrationId">,
  operationKey: string,
) {
  return {
    capability: input.capability,
    previousServiceId: input.expectedServiceId,
    serviceId: input.serviceId,
    operationDigest: digest(operationKey),
  };
}

/**
 * Writes the binding and the integration's binding revision, guarded by the
 * row versions the change was prepared from, and the operation's receipt.
 * Returns the binding revision this transaction saved.
 */
export async function saveBindingChange(
  tx: ConfigurationWriteTransaction,
  prepared: PreparedBinding,
  operation: { operationId: string; actorId: string; jobId: string },
): Promise<string> {
  const { input, change, before } = prepared;
  const prior = before.rows.find((row) => row.capability === input.capability),
    one = (rows: unknown[]) => {
      if (rows.length !== 1) throw new IntegrationBindingConflict();
    },
    target = and(
      eq(capabilityBinding.integrationId, input.integrationId),
      eq(capabilityBinding.capability, input.capability),
    );
  if (input.serviceId) {
    if (prior)
      one(
        await tx
          .update(capabilityBinding)
          .set({ serviceId: input.serviceId, updatedAt: new Date() })
          .where(and(target, sql`xmin::text=${prior._rowVersion}`))
          .returning({ id: capabilityBinding.integrationId }),
      );
    else
      one(
        await tx
          .insert(capabilityBinding)
          .values({
            integrationId: input.integrationId,
            capability: input.capability,
            serviceId: input.serviceId,
            ownerExtensionId: await ownerExtensionOf("integration", input.integrationId, tx),
          })
          .onConflictDoNothing()
          .returning({ id: capabilityBinding.integrationId }),
      );
  } else if (prior)
    one(
      await tx
        .delete(capabilityBinding)
        .where(and(target, sql`xmin::text=${prior._rowVersion}`))
        .returning({ id: capabilityBinding.integrationId }),
    );
  if (before.version)
    one(
      await tx
        .update(integrationBindingRevision)
        .set({ version: change.nextVersion, updatedAt: new Date() })
        .where(
          and(
            eq(integrationBindingRevision.integrationId, input.integrationId),
            eq(integrationBindingRevision.version, before.version.version),
            sql`xmin::text=${before.version._rowVersion}`,
          ),
        )
        .returning({ id: integrationBindingRevision.integrationId }),
    );
  else
    one(
      await tx
        .insert(integrationBindingRevision)
        .values({ integrationId: input.integrationId, version: change.nextVersion })
        .onConflictDoNothing()
        .returning({ id: integrationBindingRevision.integrationId }),
    );
  const saved = await readBindingState(input.integrationId, tx);
  if (saved.desiredRevision !== change.desiredRevision) throw new IntegrationBindingConflict();
  await tx.insert(integrationApplicationReceipt).values({
    operationId: operation.operationId,
    actorUserId: operation.actorId === "internal" ? null : operation.actorId,
    integrationId: input.integrationId,
    capability: input.capability,
    serviceId: input.serviceId,
    // The job that saved it; a retry of the same request observes that job.
    candidateId: operation.jobId,
    intentDigest: digest(change),
    savedBindingRevision: saved.revision,
    result: {
      operationId: operation.operationId,
      integrationId: input.integrationId,
      desiredRevision: saved.desiredRevision,
      database: "retained",
      runtime: "pending",
      runtimeGenerationId: null,
      ...(!prepared.integrationEnabled ? { reason: "integration_disabled" as const } : {}),
    },
  });
  return saved.revision;
}

/**
 * The saved binding as a fresh read sees it, and the provider of each
 * requirement it resolves to with the current services, automatic choices
 * included. A binding saved since is another change and never credited here.
 */
export function savedBindingExpectation(read: Read, integrationId: string, savedRevision: string) {
  const state = capturedBindingState(read, integrationId),
    integration = read.integrations.find((item) => item.id === integrationId);
  if (state.revision !== savedRevision) throw new IntegrationBindingConflict();
  if (!integration) throw new IntegrationBindingConflict("BINDING_SOURCE_CHANGED");
  const resolved = resolveRequiresForIntegration({
    manifestId: integrationId,
    requires: integration.manifest.requires,
    loadedServices: [...read.services],
    bindings: new Map(Object.entries(state.bindings)),
  });
  // An automatic fallback may keep a provider usable after a restart. It
  // cannot establish that the administrator's explicit choice is active.
  // An extension update can retire a capability while its saved row remains.
  const explicitMatches = (integration.manifest.requires ?? []).every(
    ({ capability }) =>
      !capability ||
      isPlatformOrderedCapability(capability) ||
      !Object.hasOwn(state.bindings, capability) ||
      resolved.get(capability)?.serviceId === state.bindings[capability],
  );
  return {
    desiredRevision: state.desiredRevision,
    explicitMatches,
    expected: Object.fromEntries(resolved),
  };
}

/** Replaces the receipt the saving job wrote with what it observed. */
export async function recordBindingObservation(
  tx: ConfigurationWriteTransaction,
  jobId: string,
  receipt: IntegrationApplyReceipt,
): Promise<void> {
  const rows = await tx
    .update(integrationApplicationReceipt)
    .set({ result: receipt })
    .where(
      and(
        eq(integrationApplicationReceipt.operationId, receipt.operationId),
        eq(integrationApplicationReceipt.integrationId, receipt.integrationId),
        eq(integrationApplicationReceipt.candidateId, jobId),
      ),
    )
    .returning({ id: integrationApplicationReceipt.operationId });
  if (rows.length !== 1) throw Error("Binding receipt unavailable");
}
