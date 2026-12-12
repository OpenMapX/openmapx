/**
 * The state of installed extensions: whether each is enabled, what an
 * administrator acknowledged, and which extensions a job is changing.
 */
import { ACTIVE_JOB_STATUSES } from "@openmapx/core/jobs";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "../db";
import { adminJob, adminJobStatusIn } from "../db/admin-job-schema";
import { extensionAdvisoryAck } from "../db/extension-lifecycle-schema";
import { installedExtension, installedExtensionComponent } from "../db/installed-extension-schema";
import { pendingErasureCount } from "../privacy/extension-subject-data";
import { EXTENSION_WORKFLOW_JOB_TYPES } from "./extension-workflow";
import { disabledExtensionIntegrationIds } from "./installed-extension-state";

export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type ExtensionWorkflowJobType = (typeof EXTENSION_WORKFLOW_JOB_TYPES)[number];

let checks: Promise<unknown> = Promise.resolve();

/**
 * Runs the checks that may queue a disable of their own (the revocation check
 * and the reconciliation) one after the other, so that each sees the job the
 * other queued and an extension gets one disable, not two.
 */
export function serializeExtensionChecks<T>(run: () => Promise<T>): Promise<T> {
  const next = checks.then(run, run);
  checks = next.catch(() => {});
  return next;
}

/** For the integration loader's resolver. Integration components of installed extensions whose `enabled` is false. */
export async function disabledIntegrationIds(
  activatingExtensionId?: string,
): Promise<ReadonlySet<string>> {
  return disabledExtensionIntegrationIds(db, activatingExtensionId);
}

/** Whether the extension is enabled; null when it is not installed. */
export async function extensionEnabled(id: string): Promise<boolean | null> {
  const [row] = await db
    .select({ enabled: installedExtension.enabled })
    .from(installedExtension)
    .where(eq(installedExtension.id, id))
    .limit(1);
  return row ? row.enabled : null;
}

export async function setExtensionEnabled(
  tx: DbTransaction,
  id: string,
  enabled: boolean,
): Promise<void> {
  await tx.update(installedExtension).set({ enabled }).where(eq(installedExtension.id, id));
}

/** The ids of every installed extension, standalone integrations included. */
export async function installedExtensionIds(): Promise<string[]> {
  const rows = await db
    .select({ id: installedExtension.id })
    .from(installedExtension)
    .orderBy(installedExtension.id);
  return rows.map((row) => row.id);
}

/** The stored `extension.json` of every installed catalogue extension, by id. */
export async function installedExtensionManifests(): Promise<
  Array<{ id: string; manifest: unknown }>
> {
  return db
    .select({ id: installedExtension.id, manifest: installedExtension.manifest })
    .from(installedExtension)
    .where(eq(installedExtension.installationKind, "catalog"))
    .orderBy(installedExtension.id);
}

/** An installed extension with the components it placed; null when it is not installed. */
export async function installedExtensionRecord(id: string): Promise<{
  id: string;
  name: string;
  installationKind: "catalog" | "standalone";
  installedVersion: string;
  enabled: boolean;
  /** The stored `extension.json` of the installed version. */
  manifest: unknown;
  components: Array<{ kind: "service" | "integration"; componentId: string }>;
} | null> {
  const [row] = await db
    .select({
      id: installedExtension.id,
      name: installedExtension.name,
      installationKind: installedExtension.installationKind,
      installedVersion: installedExtension.installedVersion,
      enabled: installedExtension.enabled,
      manifest: installedExtension.manifest,
    })
    .from(installedExtension)
    .where(eq(installedExtension.id, id))
    .limit(1);
  if (!row) return null;
  const components = await db
    .select({
      kind: installedExtensionComponent.kind,
      componentId: installedExtensionComponent.componentId,
    })
    .from(installedExtensionComponent)
    .where(eq(installedExtensionComponent.extensionId, id));
  return {
    ...row,
    components: components
      .filter(
        (component): component is { kind: "service" | "integration"; componentId: string } =>
          component.kind === "service" || component.kind === "integration",
      )
      .sort((left, right) =>
        left.kind === right.kind
          ? left.componentId < right.componentId
            ? -1
            : left.componentId > right.componentId
              ? 1
              : 0
          : left.kind < right.kind
            ? -1
            : 1,
      ),
  };
}

/** Erasures still pending over the extension's integration components. */
export async function extensionPendingErasures(extensionId: string): Promise<number> {
  const integrations = await db
    .select({ componentId: installedExtensionComponent.componentId })
    .from(installedExtensionComponent)
    .where(
      and(
        eq(installedExtensionComponent.extensionId, extensionId),
        eq(installedExtensionComponent.kind, "integration"),
      ),
    );
  return pendingErasureCount(integrations.map((row) => row.componentId));
}

export async function acknowledgedAdvisoryKeys(extensionId: string): Promise<Set<string>> {
  const rows = await db
    .select({ advisoryKey: extensionAdvisoryAck.advisoryKey })
    .from(extensionAdvisoryAck)
    .where(eq(extensionAdvisoryAck.extensionId, extensionId));
  return new Set(rows.map((row) => row.advisoryKey));
}

/** Records that an administrator saw the advisory; acknowledging it again changes nothing. */
export async function acknowledgeAdvisory(
  tx: DbTransaction,
  extensionId: string,
  advisoryKey: string,
): Promise<void> {
  await tx.insert(extensionAdvisoryAck).values({ extensionId, advisoryKey }).onConflictDoNothing();
}

/**
 * Extension ids with a queued, running or cancel-pending job of the five
 * extension types that is not parked for recovery. A job parked for recovery
 * stays running for good and must not block the retry that resolves it.
 * `types` narrows the job types; `exceptJobId` leaves out the job that asks.
 */
export async function activeExtensionJobIds(
  options: { types?: readonly ExtensionWorkflowJobType[]; exceptJobId?: string } = {},
): Promise<Set<string>> {
  const rows = await db
    .select({ type: adminJob.type, payload: adminJob.payload })
    .from(adminJob)
    .where(
      and(
        inArray(adminJob.type, [...(options.types ?? EXTENSION_WORKFLOW_JOB_TYPES)]),
        adminJobStatusIn(adminJob.status, ACTIVE_JOB_STATUSES),
        sql`coalesce(${adminJob.result}->'observation'->>'reason', '') <> 'recovery_required'`,
        options.exceptJobId === undefined ? undefined : ne(adminJob.id, options.exceptJobId),
      ),
    );
  const ids = new Set<string>();
  for (const { type, payload } of rows) {
    const value = (payload ?? {}) as { id?: unknown; manifest?: { id?: unknown } };
    const id = type === "extension.install" ? value.manifest?.id : value.id;
    if (typeof id === "string") ids.add(id);
  }
  return ids;
}
