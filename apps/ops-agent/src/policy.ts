import { COMPONENT_ID_PATTERN } from "@openmapx/core/component-id";
import type { ServiceAction } from "@openmapx/core/ops";
import {
  authorizeOpsResources,
  type OpsOperation,
  type OpsOperationKind,
  type OpsResourcePolicy,
} from "@openmapx/core/ops";
import type { OwnedServiceResolver } from "./owned-services";
import type { OpsTrustedClaim } from "./runtime";
import { decideRetiredServiceOperation, decideServiceAction } from "./service-action-policy";

interface OpsClaimOwner {
  role: "api" | "data-manager";
  operationKey: string;
  /** Set only by the agent's own configuration maintenance for one of its
   * steps: the step may run a workflow action. */
  maintenanceStep?: true;
}

export interface OpsResourceClaimer {
  claim(
    operation: OpsOperation,
    fingerprint: string,
    signal: AbortSignal,
    owner?: OpsClaimOwner,
  ): Promise<OpsTrustedClaim | null>;
}

export interface TrustedOpsDataSource {
  claim(
    operation: OpsOperation,
    fingerprint: string,
    signal: AbortSignal,
    owner?: OpsClaimOwner,
  ): Promise<OpsTrustedClaim["capability"] | null>;
}

export const denyAllTrustedOpsData: TrustedOpsDataSource = {
  claim: async () => null,
};

export function serviceActionForOperation(kind: OpsOperationKind): ServiceAction | null {
  switch (kind) {
    case "service.start":
      return "start";
    case "service.stop":
      return "stop";
    case "service.restart":
    case "coreService.restart":
      return "restart";
    case "service.recreate":
    case "service.recreateIsolated":
    case "service.remove":
      return "apply";
    case "service.image.stage":
    case "service.pull":
      return "pull";
    case "service.update":
      return "update";
    case "service.build":
      return "build";
    case "service.logs":
    case "service.logs.follow":
      return "logs";
    default:
      return null;
  }
}

export function createRegistryResourcePolicy(options: {
  serviceIds: Iterable<string>;
  ownedServices?: OwnedServiceResolver;
  serviceMetadata?: readonly {
    serviceId: string;
    isBuiltIn: boolean;
    buildable: boolean;
    creationDependencies?: readonly string[];
  }[];
  enabledServiceIds?: () => ReadonlySet<string>;
  integrationIds: Iterable<string>;
  trustedData: TrustedOpsDataSource;
  resourceAuthority?: Pick<
    OpsResourcePolicy,
    | "allowBackup"
    | "allowRelease"
    | "allowRegion"
    | "allowCountry"
    | "allowDataType"
    | "allowCatalogRevision"
  >;
}): OpsResourcePolicy {
  const services = new Set(options.serviceIds);
  const integrations = new Set(options.integrationIds);
  return {
    allowGlobal: () => true,
    allowService: async (kind, serviceId) => {
      if (!services.has(serviceId)) return false;
      const action = serviceActionForOperation(kind);
      if (!action) return true;
      const snapshot = options.ownedServices
        ? (await options.ownedServices.inspectOwnedServices(AbortSignal.timeout(15_000))).find(
            (s) => s.serviceId === serviceId,
          )
        : undefined;
      const service = options.serviceMetadata?.find((s) => s.serviceId === serviceId) ?? {
        serviceId,
        isBuiltIn: true,
        buildable: true,
      };
      const decision = decideServiceAction(
        {
          revisionId: "registry-v1",
          services: [service],
          enabledServiceIds: options.enabledServiceIds?.() ?? services,
        },
        snapshot,
        action,
      );
      return (
        decision.available &&
        (kind === "coreService.restart"
          ? decision.workflow === "core-restart"
          : kind === "service.image.stage"
            ? decision.execution === "direct" || decision.workflow === "image-stage"
            : decision.execution === "direct")
      );
    },
    allowBackup: options.resourceAuthority?.allowBackup ?? (() => false),
    allowPreparedRun: () => false,
    allowCandidate: () => false,
    allowRelease: options.resourceAuthority?.allowRelease ?? (() => false),
    allowRegion: options.resourceAuthority?.allowRegion ?? (() => false),
    allowCountry: options.resourceAuthority?.allowCountry ?? (() => false),
    allowDataType: options.resourceAuthority?.allowDataType ?? (() => false),
    allowCatalogRevision: options.resourceAuthority?.allowCatalogRevision ?? (() => false),
    allowIntegration: (integrationId) => integrations.has(integrationId),
    allowTrustedRevision: () => false,
  };
}

function requiresTrustedSource(operation: OpsOperation): boolean {
  switch (operation.kind) {
    case "motis.primary.promote":
    case "feedProxy.validateAndReload":
    case "stack.render":
    case "serviceSelection.apply":
    case "serviceConfig.apply":
    case "integrationConfig.apply":
    case "vault.apply":
      return true;
    default:
      return false;
  }
}

function claimedResourcePolicy(
  ordinary: OpsResourcePolicy,
  operation: OpsOperation,
): OpsResourcePolicy {
  const revisions = new Set<string>();
  const operationFields = operation as OpsOperation &
    Partial<Record<"catalogRevisionId" | "revisionId", string>>;
  for (const key of ["catalogRevisionId", "revisionId"] as const) {
    const value = operationFields[key];
    if (typeof value === "string") revisions.add(value);
  }
  return {
    ...ordinary,
    allowBackup: (kind, id) =>
      (operation.kind === "backup.create" ||
        operation.kind === "backup.restore" ||
        operation.kind === "backup.delete" ||
        operation.kind === "backup.verify" ||
        operation.kind === "backup.export.open") &&
      kind === operation.kind &&
      id === operation.backupId,
    allowPreparedRun: (id) =>
      operation.kind === "motis.primary.promote" && id === operation.preparedRunId,
    allowCandidate: (id) =>
      operation.kind === "feedProxy.validateAndReload" && id === operation.candidateId,
    allowRelease: (kind, id) =>
      operation.kind === "release.images.pull" &&
      kind === operation.kind &&
      id === operation.releaseId,
    allowRegion: (kind, id) =>
      "regionId" in operation &&
      operation.regionId !== undefined &&
      kind === operation.kind &&
      id === operation.regionId,
    allowCountry: (kind, id) =>
      operation.kind === "data.update" &&
      kind === operation.kind &&
      (operation.countryCodes ?? []).includes(id),
    allowDataType: (id) => operation.kind === "data.clean" && id === operation.dataTypeId,
    allowCatalogRevision: (kind, id) =>
      operation.kind === "data.generateApiKeys" &&
      kind === operation.kind &&
      id === operation.catalogRevisionId,
    allowTrustedRevision: (kind, id) => kind === operation.kind && revisions.has(id),
  };
}

function registryPreflightPolicy(ordinary: OpsResourcePolicy): OpsResourcePolicy {
  return {
    ...ordinary,
    allowBackup: () => true,
    allowPreparedRun: () => true,
    allowCandidate: () => true,
    allowRelease: () => true,
    allowRegion: () => true,
    allowDataType: () => true,
    allowCatalogRevision: () => true,
    allowTrustedRevision: () => true,
  };
}

function immutableClaim(
  operation: OpsOperation,
  fingerprint: string,
  source: OpsTrustedClaim["source"],
  capability: OpsTrustedClaim["capability"] = { revisionId: "registry-v1", values: {} },
): OpsTrustedClaim {
  const deepFreeze = (value: unknown): void => {
    if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  };
  const snapshot = structuredClone(operation);
  const capabilitySnapshot = structuredClone(capability);
  deepFreeze(snapshot);
  deepFreeze(capabilitySnapshot);
  return Object.freeze({
    fingerprint,
    operation: snapshot,
    source,
    capability: capabilitySnapshot,
  });
}

export function createPolicyResourceClaimer(policy: OpsResourcePolicy): OpsResourceClaimer {
  return {
    claim: async (operation, fingerprint) =>
      (await authorizeOpsResources(operation, policy))
        ? immutableClaim(operation, fingerprint, "registry")
        : null,
  };
}

export function createRegistryResourceClaimer(options: {
  serviceIds: Iterable<string>;
  ownedServices?: OwnedServiceResolver;
  serviceMetadata?: readonly {
    serviceId: string;
    isBuiltIn: boolean;
    buildable: boolean;
    creationDependencies?: readonly string[];
  }[];
  enabledServiceIds?: () => ReadonlySet<string>;
  /** Services of recorded repositories this release cannot run; only their removal is admitted. */
  retiredServiceIds?: ReadonlySet<string>;
  integrationIds: Iterable<string>;
  trustedData: TrustedOpsDataSource;
  registryRevision?: string;
  resourceAuthority?: Pick<
    OpsResourcePolicy,
    | "allowBackup"
    | "allowRelease"
    | "allowRegion"
    | "allowCountry"
    | "allowDataType"
    | "allowCatalogRevision"
  >;
}): OpsResourceClaimer {
  const registeredServiceIds = new Set(options.serviceIds);
  const policy = createRegistryResourcePolicy({ ...options, serviceIds: registeredServiceIds });
  return {
    claim: async (operation, fingerprint, signal, owner) => {
      if (signal.aborted) throw signal.reason;
      if (!requiresTrustedSource(operation)) {
        const retired = options.retiredServiceIds;
        if ("serviceId" in operation && retired?.has(operation.serviceId)) {
          // No manifest and no selection decide here: the service has neither.
          if (
            !decideRetiredServiceOperation(
              { retiredServiceIds: retired },
              operation.serviceId,
              operation.kind,
            ) ||
            !(await authorizeOpsResources(operation, {
              ...policy,
              allowService: (_kind, id) => id === operation.serviceId,
            }))
          )
            return null;
          const snapshot = options.ownedServices
            ? (await options.ownedServices.inspectOwnedServices(signal)).find(
                (s) => s.serviceId === operation.serviceId,
              )
            : undefined;
          signal.throwIfAborted();
          return immutableClaim(operation, fingerprint, "registry", {
            revisionId: options.registryRevision ?? "registry-v1",
            values: snapshot ? { ownedService: JSON.stringify(snapshot) } : {},
          });
        }
        const action = serviceActionForOperation(operation.kind);
        if ("serviceId" in operation && action && options.ownedServices) {
          const snapshot = (await options.ownedServices.inspectOwnedServices(signal)).find(
            (s) => s.serviceId === operation.serviceId,
          );
          const service = options.serviceMetadata?.find(
            (s) => s.serviceId === operation.serviceId,
          ) ?? { serviceId: operation.serviceId, isBuiltIn: true, buildable: true };
          const decision = decideServiceAction(
            {
              revisionId: options.registryRevision ?? "registry-v1",
              services: [service],
              enabledServiceIds: options.enabledServiceIds?.() ?? registeredServiceIds,
            },
            snapshot,
            action,
          );
          // A coordinator pull is only the first step of its update, which names
          // its candidate; a bare data-manager pull stays unavailable.
          const checkedCoordinatorUpdate =
            operation.kind === "service.pull" &&
            operation.serviceId === "data-manager" &&
            !!operation.candidateId &&
            decideServiceAction(
              {
                revisionId: options.registryRevision ?? "registry-v1",
                services: [service],
                enabledServiceIds: options.enabledServiceIds?.() ?? registeredServiceIds,
              },
              snapshot,
              "update",
            ).workflow === "coordinator-update";
          if (
            !registeredServiceIds.has(operation.serviceId) ||
            (!decision.available &&
              !checkedCoordinatorUpdate &&
              !(
                operation.kind === "service.remove" &&
                !service.isBuiltIn &&
                decision.reason === "disabled"
              )) ||
            (decision.execution !== "direct" &&
              !checkedCoordinatorUpdate &&
              !(operation.kind === "service.image.stage" && decision.workflow === "image-stage") &&
              !(operation.kind === "coreService.restart" && decision.workflow === "core-restart") &&
              !(
                owner?.maintenanceStep &&
                (operation.kind === "service.recreate" ||
                  operation.kind === "service.recreateIsolated")
              ))
          )
            return null;
          if (
            !(await authorizeOpsResources(operation, {
              ...policy,
              allowService: (_kind, id) => id === operation.serviceId,
            }))
          )
            return null;
          signal.throwIfAborted();
          // The admission is bound to the immutable ID and full verified provenance.
          const claim = immutableClaim(operation, fingerprint, "registry", {
            revisionId: options.registryRevision ?? "registry-v1",
            values: snapshot ? { ownedService: JSON.stringify(snapshot) } : {},
          });
          return claim;
        }
        return (await authorizeOpsResources(operation, policy))
          ? immutableClaim(
              operation,
              fingerprint,
              "registry",
              options.registryRevision
                ? { revisionId: options.registryRevision, values: {} }
                : undefined,
            )
          : null;
      }
      if (!(await authorizeOpsResources(operation, registryPreflightPolicy(policy)))) {
        return null;
      }
      if (signal.aborted) return null;
      const capability = await options.trustedData.claim(operation, fingerprint, signal, owner);
      if (!capability) return null;
      if (signal.aborted) return null;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(capability.revisionId)) {
        return null;
      }
      if (
        !capability.values ||
        typeof capability.values !== "object" ||
        Array.isArray(capability.values) ||
        Object.keys(capability.values).length > 64 ||
        Object.entries(capability.values).some(
          ([key, value]) =>
            !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(key) ||
            (value !== null && !["string", "number", "boolean"].includes(typeof value)) ||
            (typeof value === "number" && !Number.isFinite(value)),
        ) ||
        Buffer.byteLength(JSON.stringify(capability), "utf8") > 512 * 1024
      ) {
        return null;
      }
      if (!(await authorizeOpsResources(operation, claimedResourcePolicy(policy, operation)))) {
        return null;
      }
      return immutableClaim(operation, fingerprint, "trusted-data", capability);
    },
  };
}

export function createProductionRegistryResourceClaimer<
  Service extends { serviceId: string; enabled: boolean; isBuiltIn: boolean },
>(options: {
  services: Iterable<Service>;
  ownedServices?: OwnedServiceResolver;
  serviceMetadata?: (services: readonly Service[]) => readonly {
    serviceId: string;
    isBuiltIn: boolean;
    buildable: boolean;
    creationDependencies?: readonly string[];
  }[];
  integrationIds: Iterable<string>;
  trustedData: TrustedOpsDataSource;
  resourceAuthority?: Pick<
    OpsResourcePolicy,
    | "allowBackup"
    | "allowRelease"
    | "allowRegion"
    | "allowCountry"
    | "allowDataType"
    | "allowCatalogRevision"
  >;
  enabledServiceIds?: (
    services: readonly Service[],
    retiredServiceIds: ReadonlySet<string>,
  ) => ReadonlySet<string>;
  loadAuthority?: () => Promise<{
    revisionId: string;
    services: readonly Service[];
    integrationIds: readonly string[];
    retiredServiceIds?: readonly string[];
  }>;
}): OpsResourceClaimer {
  const builtIns = [...options.services].filter((service) => service.isBuiltIn);
  const serviceIds = builtIns.map((service) => service.serviceId);
  const initialEnabled = new Set(
    builtIns.filter((service) => service.enabled).map((service) => service.serviceId),
  );
  if (!options.loadAuthority) {
    return createRegistryResourceClaimer({
      serviceIds,
      ownedServices: options.ownedServices,
      serviceMetadata: options.serviceMetadata?.(builtIns),
      enabledServiceIds: () => options.enabledServiceIds?.(builtIns, new Set()) ?? initialEnabled,
      integrationIds: options.integrationIds,
      trustedData: options.trustedData,
      resourceAuthority: options.resourceAuthority,
    });
  }
  return {
    claim: async (operation, fingerprint, signal, owner) => {
      const authority = await options.loadAuthority?.();
      if (!authority || signal.aborted) return null;
      const id = COMPONENT_ID_PATTERN;
      const retired = authority.retiredServiceIds ?? [];
      if (
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(authority.revisionId) ||
        retired.length > 256 ||
        retired.some((serviceId) => !id.test(serviceId)) ||
        new Set([...authority.services.map((service) => service.serviceId), ...retired]).size !==
          authority.services.length + retired.length ||
        authority.services.length > 256 ||
        authority.integrationIds.length > 256 ||
        authority.services.some(
          (service) =>
            !id.test(service.serviceId) ||
            typeof service.enabled !== "boolean" ||
            typeof service.isBuiltIn !== "boolean",
        ) ||
        authority.integrationIds.some((integrationId) => !id.test(integrationId)) ||
        new Set(authority.services.map((service) => service.serviceId)).size !==
          authority.services.length ||
        new Set(authority.integrationIds).size !== authority.integrationIds.length
      ) {
        return null;
      }
      const trustedData: TrustedOpsDataSource = {
        claim: async (...args) => {
          const capability = await options.trustedData.claim(...args);
          if (!capability || capability.values.authorityRevision !== undefined) return null;
          return {
            ...capability,
            values: { ...capability.values, authorityRevision: authority.revisionId },
          };
        },
      };
      const retiredServiceIds = new Set(retired);
      return createRegistryResourceClaimer({
        serviceIds: authority.services.map((service) => service.serviceId),
        ownedServices: options.ownedServices,
        serviceMetadata: options.serviceMetadata?.(authority.services),
        enabledServiceIds: () =>
          options.enabledServiceIds?.(authority.services, retiredServiceIds) ?? initialEnabled,
        retiredServiceIds,
        integrationIds: authority.integrationIds,
        trustedData,
        registryRevision: authority.revisionId,
        resourceAuthority: options.resourceAuthority,
      }).claim(operation, fingerprint, signal, owner);
    },
  };
}
