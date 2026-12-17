import {
  closeControlInstallation,
  observeConfigurationSources,
  openControlInstallation,
} from "@openmapx/core/build-artifacts";
import { services as coreServices } from "@openmapx/core/server";
import type { OpsRuntime } from "./runtime";
export interface TrustedConfigurationRuntimeOptions {
  services: readonly coreServices.LoadedService[];
  loadAuthority?: () => Promise<TrustedConfigurationAuthoritySnapshot>;
  infraDir: string;
  env?: NodeJS.ProcessEnv;
}
export interface TrustedConfigurationAuthoritySnapshot {
  revisionId: string;
  services: readonly coreServices.LoadedService[];
  integrationSchemas: ReadonlyMap<string, Record<string, unknown>>;
  /** Installed integrations left out of the schemas, and why. */
  integrationProblems?: readonly coreServices.IntegrationAuthorityProblem[];
  /**
   * Services of recorded community repositories this release cannot run,
   * sorted by id. They are not loaded; only their removal is admitted.
   */
  retiredServices?: readonly RetiredService[];
}

/** A service of a recorded community repository this release sets aside. */
export interface RetiredService {
  serviceId: string;
  repository: string;
  extensionId: string | null;
  requiredPlatform: string;
  reason: "platform" | "rules";
}

/** The ids of an authority snapshot's retired services. */
export function retiredServiceIds(
  authority: Pick<TrustedConfigurationAuthoritySnapshot, "retiredServices">,
): ReadonlySet<string> {
  return new Set((authority.retiredServices ?? []).map((service) => service.serviceId));
}

/**
 * The enabled services of the applied generation, or null before the first
 * render. A generation an earlier release rendered may still select a service
 * this release retired; `retiredIds` are left out of it.
 */
export function readTrustedEnabledServiceIds(
  infraDir: string,
  services: readonly coreServices.LoadedService[],
  retiredIds?: ReadonlySet<string>,
): ReadonlySet<string> | null {
  try {
    return coreServices.readAppliedServiceIds(infraDir, services, {
      ...(retiredIds ? { ignoredIds: retiredIds } : {}),
    });
  } catch {
    throw new Error("Applied selection unavailable");
  }
}

export function installTrustedConfigurationRuntime(
  runtime: OpsRuntime,
  options: TrustedConfigurationRuntimeOptions,
): void {
  runtime["configuration.sources.inspect"] = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const authority = await options.loadAuthority?.();
      const services = authority?.services ?? options.services;
      const installation = openControlInstallation({
        infraDir: options.infraDir,
        role: "ops-agent",
        serviceIds: services.map((service) => service.manifest.id),
      });
      try {
        const observed = observeConfigurationSources({
          installation,
          infraDir: options.infraDir,
          services,
          authorityRevision: authority?.revisionId ?? "registry-v1",
          env: options.env,
        });
        if ((await options.loadAuthority?.())?.revisionId !== authority?.revisionId) continue;
        return observed;
      } finally {
        closeControlInstallation(installation);
      }
    }
    throw Error("Host sources unavailable");
  };
}
