import { join } from "node:path";
import {
  leaseStoreDirectory,
  loadControlStartup,
  openLeaseStore,
} from "@openmapx/core/build-artifacts";
import { readOpsTokenFile } from "@openmapx/core/ops";
import { repoPaths, services } from "@openmapx/core/server";
import {
  createDefaultFixedCli,
  inspectBackupAuthority,
  loadConfiguredResourceAuthority,
  runScheduledBackupRetention,
} from "./administrative-runtime";
import { startOpsAgentServer } from "./bootstrap";
import { loadOpsAgentConfig } from "./config";
import { describeDeploymentUserAtStart } from "./deployment-user-at-start";
import { openOpsJobJournal } from "./journal";
import { createProductionRegistryResourceClaimer } from "./policy";
import {
  createProductionOpsRuntime,
  productionBackupReads,
  productionOwnedServices,
  productionReleaseEffects,
} from "./production-runtime";
import { observeHostReleaseAttempts } from "./release-launcher";
import { agentLogLine, describeServiceFilesAtStart } from "./service-files-at-start";
import {
  afterValidatedServiceAuthority,
  resolveBootstrapEnabledServiceIds,
} from "./startup-authority";
import { readTrustedEnabledServiceIds, retiredServiceIds } from "./trusted-config-runtime";
import { createTrustedConfigurationAuthorityLoader } from "./trusted-configuration-authority";

async function main(): Promise<void> {
  const config = loadOpsAgentConfig();
  // The release's manifests and service files apply, with the operator's
  // overrides; the checkout's no longer do. Reported, never fatal at start.
  for (const line of describeServiceFilesAtStart(join(config.rootDir, "infra", "docker"))) {
    process.stderr.write(`${agentLogLine(line)}\n`);
  }
  await afterValidatedServiceAuthority(config.rootDir, async (releaseAuthority) => {
    const [apiToken, dataManagerToken] = await Promise.all([
      readOpsTokenFile(config.apiTokenFile),
      readOpsTokenFile(config.dataManagerTokenFile),
    ]);
    const builtInServices = releaseAuthority.services.map((service) => structuredClone(service));
    const paths = repoPaths(config.rootDir);
    const authorityOptions = {
      rootDir: config.rootDir,
      builtInAuthorityDigest: releaseAuthority.digest,
    };
    // The generations the agent writes require UID and GID in .env, which
    // only a render on the host writes. Problems are reported, not fatal.
    for (const line of describeDeploymentUserAtStart(paths.infraDir)) {
      process.stderr.write(`${line}\n`);
    }
    // Compose interpolates infra/docker/.env into every service; one that is
    // not the operator's alone is refused by every stack command.
    const environmentProblem = services.deploymentEnvironmentFileProblem(
      join(paths.infraDir, ".env"),
    );
    if (environmentProblem) process.stderr.write(`${environmentProblem}\n`);
    // The operator's selection can name installed community services as well
    // as built-in ones.
    const startAuthority = await createTrustedConfigurationAuthorityLoader({
      ...authorityOptions,
      builtInServices,
    })();
    const communityServices = startAuthority.services.filter((service) => !service.isBuiltIn);
    // The host CLI owns selection. Report incompatible services without editing roots.
    const startRetiredIds = retiredServiceIds(startAuthority);
    for (const retired of startAuthority.retiredServices ?? []) {
      process.stderr.write(
        retired.reason === "platform"
          ? `Community service "${retired.serviceId}" is not loaded: it needs platform ${retired.requiredPlatform}; this release provides ${services.PLATFORM_VERSION}\n`
          : `Community service "${retired.serviceId}" is not loaded: this release's manifest rules refuse it\n`,
      );
    }
    const bootstrapEnabledServiceIds = resolveBootstrapEnabledServiceIds(
      [...builtInServices, ...communityServices],
      services.readDesiredSelection(paths.infraDir),
      startRetiredIds,
      paths.infraDir,
    );
    for (const service of builtInServices) {
      service.enabled = bootstrapEnabledServiceIds.has(service.manifest.id);
    }
    const journal = await openOpsJobJournal(config.journalFile);
    const foreignRows = journal.foreignRecords();
    if (foreignRows.length > 0) {
      const recovery = foreignRows.filter((row) => row.recoveryRequired).length;
      process.stderr.write(
        `Kept ${foreignRows.length} job journal row(s) that another release recorded in a form this release cannot read; ${recovery} need recovery. Callers asking for them are told so\n`,
      );
    }
    // Every lease lives in one store, which the agent, the host CLI and
    // data-manager each open.
    const leaseStore = openLeaseStore({
      directory: leaseStoreDirectory(paths.infraDir),
      purpose: "ops-agent",
    });
    const controlStartup = loadControlStartup({
      infraDir: paths.infraDir,
      role: "ops-agent",
      // Retired services stay targets: the maintenance steps an earlier release
      // froze name them, and their removal must still be admitted.
      serviceIds: [
        ...[...builtInServices, ...communityServices].map((s) => s.manifest.id),
        ...startRetiredIds,
      ],
    });
    if (controlStartup.reason) console.error(controlStartup.reason);
    const authorityLoader = createTrustedConfigurationAuthorityLoader({
      ...authorityOptions,
      builtInServices,
    });
    const initialAuthority = await authorityLoader();
    for (const { integrationId, problem } of initialAuthority.integrationProblems ?? []) {
      process.stderr.write(`Integration "${integrationId}" is not loaded: ${problem}\n`);
    }
    const administrativeCli = createDefaultFixedCli(config.rootDir);
    const runtime = await createProductionOpsRuntime({
      rootDir: config.rootDir,
      stack: paths,
      loadAuthority: authorityLoader,
      runFixedCli: administrativeCli,
      apiToken,
      leases: leaseStore,
      ...(controlStartup.installation ? { controlInstallation: controlStartup.installation } : {}),
    });
    const releaseEffects = productionReleaseEffects(runtime);
    const backupReads = productionBackupReads(runtime);
    // A prune that found the store busy runs again an hour later, until it runs.
    let retentionRetry: NodeJS.Timeout | undefined;
    const runBackupRetention = () => {
      void runScheduledBackupRetention(config.rootDir, administrativeCli, {
        claims: backupReads.claims,
      }).then(
        (outcome) => {
          if (outcome !== "busy" || retentionRetry) return;
          retentionRetry = setTimeout(
            () => {
              retentionRetry = undefined;
              // The host CLI may have committed the update just before losing
              // its status write. Repair that status without launching any work.
              let checking = false;
              const observeRelease = async () => {
                if (checking) return;
                checking = true;
                try {
                  await observeHostReleaseAttempts(paths, AbortSignal.timeout(60000));
                } catch {
                  console.warn("Release status observation failed");
                } finally {
                  checking = false;
                }
              };
              void observeRelease();
              setInterval(observeRelease, 5000).unref();
              runBackupRetention();
            },
            60 * 60 * 1_000,
          );
          retentionRetry.unref();
        },
        () => undefined,
      );
    };
    const policyAuthority = async () => {
      const authority = await authorityLoader();
      return {
        revisionId: `${authority.revisionId.slice(0, 48)}-${loadConfiguredResourceAuthority().revisionId}`,
        services: authority.services.map((service) => ({
          serviceId: service.manifest.id,
          enabled: service.enabled,
          isBuiltIn: service.isBuiltIn,
          selectionAuthority: service,
        })),
        retiredServiceIds: [...retiredServiceIds(authority)],
      };
    };
    const initialPolicyAuthority = await policyAuthority();
    await startOpsAgentServer(
      {
        tokens: { api: apiToken, "data-manager": dataManagerToken },
        leaseStore,
        resourceClaimer: createProductionRegistryResourceClaimer({
          services: initialPolicyAuthority.services,
          loadAuthority: policyAuthority,
          ownedServices: productionOwnedServices(runtime),
          serviceMetadata: (authorityServices) =>
            authorityServices.map((service) => ({
              serviceId: service.serviceId,
              isBuiltIn: service.isBuiltIn,
              creationDependencies: services.serviceCreationDependencyIds(
                authorityServices.map((value) => value.selectionAuthority),
                [service.serviceId],
              ),
            })),
          enabledServiceIds: (authorityServices, retiredIds) => {
            const trusted = readTrustedEnabledServiceIds(
              paths.infraDir,
              authorityServices.map((service) => service.selectionAuthority),
              retiredIds,
            );
            return trusted ?? bootstrapEnabledServiceIds;
          },
          resourceAuthority: {
            allowBackup: (kind, backupId) => inspectBackupAuthority(config.rootDir, kind, backupId),
          },
        }),
        journal,
        controlInstallation: controlStartup.installation,
        runtime,
        backupClaims: backupReads.claims,
        ...(backupReads.streams ? { backupStreams: backupReads.streams } : {}),
        audit: (event) => process.stdout.write(`${JSON.stringify(event)}\n`),
      },
      releaseEffects,
      { host: config.host, port: config.port },
      () => {
        runBackupRetention();
        const retentionTimer = setInterval(runBackupRetention, 24 * 60 * 60 * 1_000);
        retentionTimer.unref();
      },
    );
  });
}

void main().catch((error: unknown) => {
  // Only the message: startup errors carry fixed reasons, never key material.
  const reason = error instanceof Error ? `: ${error.message}` : "";
  process.stderr.write(`ops-agent failed to start${reason}\n`);
  process.exitCode = 1;
});
