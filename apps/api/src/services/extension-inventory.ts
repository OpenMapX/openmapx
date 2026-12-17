import type { ApprovedGrants } from "@openmapx/core/api-contracts";
import { services as coreServices } from "@openmapx/core/server";
import { eq } from "drizzle-orm";
import type { db } from "../db";
import {
  installedExtension,
  installedExtensionComponent,
  installedIntegration,
  serviceRepository,
} from "../db/schema";
import { tagOwnedConfigurationRows } from "./extension-name-claims";
import type { InstallExtensionOptions } from "./extension-preview";

/** The installer and the host's confirmed decision project the same inventory. */
export async function writeExtensionInventory(
  tx: Pick<typeof db, "select" | "insert" | "update" | "delete">,
  opts: Pick<InstallExtensionOptions, "manifest" | "sourceUrl" | "sourceTrust"> & {
    transactionId?: string;
    enabled?: boolean;
    approved: ApprovedGrants;
    installedByUserId: string | null;
    pendingServiceRepoRows: (typeof serviceRepository.$inferInsert)[];
    pendingIntegrationRows: { id: string; repository: string; transactionId: string }[];
    services: ReadonlyMap<string, { commit: string; manifest: { container: { digest?: string } } }>;
    now: Date;
  },
) {
  const {
    manifest,
    pendingIntegrationRows,
    pendingServiceRepoRows,
    approved,
    services,
    now,
    installedByUserId,
  } = opts;
  const components = coreServices.extensionComponentSummary(manifest);
  for (const row of pendingServiceRepoRows) {
    await tx
      .insert(serviceRepository)
      .values(row)
      .onConflictDoUpdate({
        target: serviceRepository.hash,
        set: {
          lastSha: row.lastSha,
          pinnedRef: row.pinnedRef,
          lastTransactionId: row.lastTransactionId,
        },
      });
  }
  for (const row of pendingIntegrationRows) {
    await tx
      .insert(installedIntegration)
      .values({
        id: row.id,
        repository: row.repository,
        installedVersion: manifest.version,
        sourceType: "registry",
        installedAt: now,
        updatedAt: now,
        installedByUserId,
        lastTransactionId: row.transactionId,
      })
      .onConflictDoUpdate({
        target: installedIntegration.id,
        set: {
          repository: row.repository,
          installedVersion: manifest.version,
          sourceType: "registry",
          updatedAt: now,
          lastTransactionId: row.transactionId,
        },
      });
  }

  await tx
    .insert(installedExtension)
    .values({
      id: manifest.id,
      name: manifest.name,
      sourceUrl: opts.sourceUrl ?? null,
      sourceTrust: opts.sourceTrust,
      installedVersion: manifest.version,
      manifest: manifest as unknown as Record<string, unknown>,
      enabled: opts.enabled ?? true,
      ...(opts.transactionId ? { lastOperationId: opts.transactionId } : {}),
      approvedGrants: approved,
      installedAt: now,
      updatedAt: now,
      installedByUserId,
    })
    .onConflictDoUpdate({
      target: installedExtension.id,
      set: {
        name: manifest.name,
        sourceUrl: opts.sourceUrl ?? null,
        sourceTrust: opts.sourceTrust,
        installedVersion: manifest.version,
        manifest: manifest as unknown as Record<string, unknown>,
        enabled: opts.enabled ?? true,
        ...(opts.transactionId ? { lastOperationId: opts.transactionId } : {}),
        approvedGrants: approved,
        updatedAt: now,
      },
    });

  await tx
    .delete(installedExtensionComponent)
    .where(eq(installedExtensionComponent.extensionId, manifest.id));
  if (components.length > 0) {
    await tx.insert(installedExtensionComponent).values(
      components.map((c) => {
        const service = c.kind === "service" ? services.get(c.id) : undefined;
        return {
          extensionId: manifest.id,
          kind: c.kind,
          componentId: c.id,
          resolvedCommit: service?.commit ?? null,
          imageDigest: service?.manifest.container.digest ?? null,
        };
      }),
    );
  }
  await tagOwnedConfigurationRows(tx, manifest.id, components);
}
