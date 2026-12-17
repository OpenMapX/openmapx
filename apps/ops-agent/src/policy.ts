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
import { decideServiceAction } from "./service-action-policy";

interface OpsClaimOwner {
  role: "api" | "data-manager";
  operationKey: string;
}

export interface OpsResourceClaimer {
  claim(
    operation: OpsOperation,
    fingerprint: string,
    signal: AbortSignal,
    owner?: OpsClaimOwner,
  ): Promise<OpsTrustedClaim | null>;
}

export function serviceActionForOperation(kind: OpsOperationKind): ServiceAction | null {
  switch (kind) {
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
    creationDependencies?: readonly string[];
  }[];
  enabledServiceIds?: () => ReadonlySet<string>;
  resourceAuthority?: Pick<OpsResourcePolicy, "allowBackup">;
}): OpsResourcePolicy {
  const services = new Set(options.serviceIds);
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
      return decision.available && decision.execution === "direct";
    },
    allowBackup: options.resourceAuthority?.allowBackup ?? (() => false),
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
    creationDependencies?: readonly string[];
  }[];
  enabledServiceIds?: () => ReadonlySet<string>;
  /** Services of recorded repositories this release cannot run; only their removal is admitted. */
  retiredServiceIds?: ReadonlySet<string>;
  registryRevision?: string;
  resourceAuthority?: Pick<OpsResourcePolicy, "allowBackup">;
}): OpsResourceClaimer {
  const registeredServiceIds = new Set(options.serviceIds);
  const policy = createRegistryResourcePolicy({ ...options, serviceIds: registeredServiceIds });
  return {
    claim: async (operation, fingerprint, signal) => {
      if (signal.aborted) throw signal.reason;
      const action = serviceActionForOperation(operation.kind);
      if ("serviceId" in operation && action && options.ownedServices) {
        const snapshot = (await options.ownedServices.inspectOwnedServices(signal)).find(
          (s) => s.serviceId === operation.serviceId,
        );
        const service = options.serviceMetadata?.find(
          (s) => s.serviceId === operation.serviceId,
        ) ?? { serviceId: operation.serviceId, isBuiltIn: true };
        const decision = decideServiceAction(
          {
            revisionId: options.registryRevision ?? "registry-v1",
            services: [service],
            enabledServiceIds: options.enabledServiceIds?.() ?? registeredServiceIds,
          },
          snapshot,
          action,
        );
        if (
          !registeredServiceIds.has(operation.serviceId) ||
          !decision.available ||
          decision.execution !== "direct"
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
    creationDependencies?: readonly string[];
  }[];
  resourceAuthority?: Pick<OpsResourcePolicy, "allowBackup">;
  enabledServiceIds?: (
    services: readonly Service[],
    retiredServiceIds: ReadonlySet<string>,
  ) => ReadonlySet<string>;
  loadAuthority?: () => Promise<{
    revisionId: string;
    services: readonly Service[];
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
        authority.services.some(
          (service) =>
            !id.test(service.serviceId) ||
            typeof service.enabled !== "boolean" ||
            typeof service.isBuiltIn !== "boolean",
        ) ||
        new Set(authority.services.map((service) => service.serviceId)).size !==
          authority.services.length
      ) {
        return null;
      }
      const retiredServiceIds = new Set(retired);
      return createRegistryResourceClaimer({
        serviceIds: authority.services.map((service) => service.serviceId),
        ownedServices: options.ownedServices,
        serviceMetadata: options.serviceMetadata?.(authority.services),
        enabledServiceIds: () =>
          options.enabledServiceIds?.(authority.services, retiredServiceIds) ?? initialEnabled,
        retiredServiceIds,

        registryRevision: authority.revisionId,
        resourceAuthority: options.resourceAuthority,
      }).claim(operation, fingerprint, signal, owner);
    },
  };
}
