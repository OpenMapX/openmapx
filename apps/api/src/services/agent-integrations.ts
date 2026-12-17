import { join } from "node:path";
import { services as coreServices, findRepoRoot } from "@openmapx/core/server";
import { processLogger } from "../process-logger";

export type InstalledIntegrationsSnapshot = ReturnType<
  typeof coreServices.installedIntegrationInventory
>;
export type AgentInstalledIntegration = InstalledIntegrationsSnapshot["integrations"][number];

/** Every integration the agent records, with its file digests, and the directories it does not. */
export async function readInstalledIntegrations(
  options: { signal?: AbortSignal } = {},
): Promise<InstalledIntegrationsSnapshot> {
  options.signal?.throwIfAborted();
  const infraDir = join(findRepoRoot(), "infra", "docker");
  const records =
    process.env.NODE_ENV === "production"
      ? coreServices.readIntegrationRecordsAt(DEPLOYED_INTEGRATION_RECORDS_DIR)
      : coreServices.readIntegrationRecords(infraDir);
  const custom =
    process.env.OPENMAPX_CUSTOM_INTEGRATIONS_DIR?.trim() ||
    coreServices.agentStatePaths(infraDir).customIntegrations;
  return coreServices.installedIntegrationInventory(records, custom);
}

// ---------------------------------------------------------------------------
// What the integration host loads
// ---------------------------------------------------------------------------

/** An installed integration the agent recorded intact, with the digest of every file it installed. */
export interface LoadableIntegration {
  integrationId: string;
  extensionId: string | null;
  files: Array<{ path: string; sha256: string }>;
}

/** The deployed API has a fixed read-only mount for the records. */
export const DEPLOYED_INTEGRATION_RECORDS_DIR = "/var/lib/openmapx/integration-records";

/**
 * Set to `1` in an API run from a trusted checkout outside production to load
 * every installed integration directory as it is, without the agent's
 * records. A deployed API refuses it.
 */
export const TRUST_CHECKOUT_INTEGRATIONS_ENV = "OPENMAPX_TRUST_CHECKOUT_INTEGRATIONS";

/**
 * Where the integration host takes installed integrations from: the agent's
 * records in `directory`, against which every file is verified, or, for an
 * explicitly trusted checkout, the directory as it is.
 */
export type InstalledIntegrationTrust =
  | { kind: "records"; directory: string }
  | { kind: "development"; infraDir: string }
  | { kind: "checkout" };

/**
 * A deployed API (`NODE_ENV=production`) always verifies against the records
 * mounted at the fixed path, whether or not an agent is configured. Outside
 * production the checkout's own records are used, unless the checkout is
 * trusted explicitly.
 */
export function installedIntegrationTrust(
  env: NodeJS.ProcessEnv,
  checkoutInfraDir: string,
): InstalledIntegrationTrust {
  const trustCheckout = env[TRUST_CHECKOUT_INTEGRATIONS_ENV]?.trim() === "1";
  if (env.NODE_ENV === "production") {
    if (trustCheckout)
      processLogger.error(
        { component: "integrations" },
        `${TRUST_CHECKOUT_INTEGRATIONS_ENV} is ignored in production; installed integrations are verified against the operations agent's records`,
      );
    return { kind: "records", directory: DEPLOYED_INTEGRATION_RECORDS_DIR };
  }
  return trustCheckout ? { kind: "checkout" } : { kind: "development", infraDir: checkoutInfraDir };
}

/**
 * The installed integrations the integration host may load: those whose
 * record the agent wrote intact, with the files it recorded, which the host
 * verifies as it reads them. Read afresh on every load; nothing is cached and
 * the agent is not asked. A records directory that is missing or not the
 * agent's own yields none. A trusted checkout returns null, and the directory
 * is scanned as it is.
 */
export async function readLoadableIntegrations(
  trust: InstalledIntegrationTrust,
  options: { uid?: number } = {},
): Promise<LoadableIntegration[] | null> {
  if (trust.kind === "checkout") return null;
  let reading: coreServices.IntegrationRecordsReading;
  try {
    // A fresh checkout may lack the host store. In production the missing
    // mount is an installation error. Neither case authorizes a directory scan.
    reading =
      trust.kind === "development"
        ? coreServices.readIntegrationRecords(trust.infraDir, options.uid)
        : coreServices.readIntegrationRecordsAt(trust.directory, options.uid);
  } catch (error) {
    processLogger.error(
      { component: "integrations", err: error },
      "The operations agent's integration records cannot be read; no installed integration is loaded",
    );
    return [];
  }
  for (const integrationId of reading.unreadable) {
    processLogger.warn(
      { component: "integrations", integrationId },
      "An installed integration is not loaded: its record cannot be read; it needs to be reinstalled",
    );
  }
  const loadable: LoadableIntegration[] = [];
  for (const record of reading.records.values()) {
    if (record.status !== "ok") {
      processLogger.warn(
        { component: "integrations", integrationId: record.integrationId },
        `An installed integration is not loaded: ${record.reason ?? "it needs to be reinstalled"}`,
      );
      continue;
    }
    loadable.push({
      integrationId: record.integrationId,
      extensionId: record.extensionId,
      files: record.files,
    });
  }
  loadable.sort((left, right) => (left.integrationId < right.integrationId ? -1 : 1));
  return loadable;
}
