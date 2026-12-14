/**
 * Which extensions are installed and enabled, and which jobs are changing them.
 */
import { ACTIVE_JOB_STATUSES } from "@openmapx/core/jobs";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "../db";
import { adminJob, adminJobStatusIn } from "../db/admin-job-schema";
import { installedExtension, installedExtensionComponent } from "../db/installed-extension-schema";
import { pendingErasureCount } from "../privacy/extension-subject-data";
import { EXTENSION_WORKFLOW_JOB_TYPES } from "./extension-workflow";
import { disabledExtensionIntegrationIds } from "./installed-extension-state";

export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type ExtensionWorkflowJobType = (typeof EXTENSION_WORKFLOW_JOB_TYPES)[number];

let checks: Promise<unknown> = Promise.resolve();

/**
 * Serialize notice evaluation and local compatibility reconciliation so they
 * see one another's changes to the installed state and pending teardowns.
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
export async function extensionEnabled(
  id: string,
  database: DbTransaction | typeof db = db,
): Promise<boolean | null> {
  const [row] = await database
    .select({ enabled: installedExtension.enabled })
    .from(installedExtension)
    .where(eq(installedExtension.id, id))
    .limit(1);
  return row ? row.enabled : null;
}

/** Hold enabled rows through agent admission only. A concurrent host disable
 * (including its offline SQL path) must wait until the agent has acquired its
 * leases, or win first and prevent us from initiating the operation. */
export async function withExtensionAdmission<T>(
  owners: string[],
  admit: (allowed: boolean) => Promise<T>,
): Promise<T> {
  if (!owners.length) return admit(true);
  const accepted = await db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: installedExtension.id })
      .from(installedExtension)
      .where(and(inArray(installedExtension.id, owners), eq(installedExtension.enabled, true)))
      .orderBy(installedExtension.id)
      .for("share");
    if (rows.length !== owners.length) return null;
    return { value: await admit(true) };
  });
  // Looking up a prior receipt needs neither a pool connection nor row locks.
  return accepted ? accepted.value : admit(false);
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
