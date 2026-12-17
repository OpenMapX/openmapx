import { createHash } from "node:crypto";
import { COMPONENT_ID_PATTERN } from "@openmapx/core/component-id";
import { services as coreServices } from "@openmapx/core/server";
import type {
  RetiredService,
  TrustedConfigurationAuthoritySnapshot,
} from "./trusted-config-runtime";

const {
  assertTrustedConfigurationSchema,
  loadRecordedCommunityState,
  loadTrustedIntegrationAuthority,
} = coreServices;

const FAILED = "Trusted configuration authority rejected";
const SERVICE_ID = COMPONENT_ID_PATTERN;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function deepFreeze(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) deepFreeze(child);
  Object.freeze(value);
}

export function createTrustedConfigurationAuthorityLoader(options: {
  rootDir: string;
  builtInServices: readonly coreServices.LoadedService[];
  builtInAuthorityDigest?: string;
  hooks?: coreServices.TrustedAuthorityReadHooks;
}): () => Promise<TrustedConfigurationAuthoritySnapshot> {
  const builtInIds = new Set<string>();
  const builtIns = options.builtInServices.map((service) => {
    if (
      !service.isBuiltIn ||
      !SERVICE_ID.test(service.manifest.id) ||
      builtInIds.has(service.manifest.id)
    ) {
      throw new Error(FAILED);
    }
    builtInIds.add(service.manifest.id);
    assertTrustedConfigurationSchema(service.manifest.configSchema);
    return structuredClone(service);
  });
  return async () => {
    try {
      // Built-ins come from the release; community services only as the agent
      // recorded them, by digest; integration schemas from the release, plus
      // the checked installed ones. None of it rests on the checkout's file
      // permissions.
      const recorded = loadRecordedCommunityState(options.rootDir);
      const community = recorded.services.map(({ service }) => service);
      const services = [...builtIns.map((service) => structuredClone(service)), ...community];
      // A repository this release cannot run is set aside; its services stay
      // known by id so that their containers can still be removed.
      const retiredServices: RetiredService[] = recorded.incompatible
        .flatMap((repository) =>
          repository.serviceIds.map((serviceId) => ({
            serviceId,
            repository: repository.repository,
            extensionId: repository.extensionId,
            requiredPlatform: repository.requiredPlatform,
            reason: repository.reason,
          })),
        )
        .sort((left, right) => left.serviceId.localeCompare(right.serviceId));
      const ids = [
        ...services.map((service) => service.manifest.id),
        ...retiredServices.map((service) => service.serviceId),
      ];
      if (new Set(ids).size !== ids.length) {
        throw new Error(FAILED);
      }
      const integrations = loadTrustedIntegrationAuthority(options.rootDir, {
        ...(options.hooks?.beforeManifestOpen
          ? {
              beforeInstalledManifestRead: (_id: string, path: string) =>
                options.hooks?.beforeManifestOpen?.("integration", path),
            }
          : {}),
      });
      const integrationSchemas = integrations.schemas;
      const digest = createHash("sha256").update("openmapx-trusted-authority-v1\0");
      if (options.builtInAuthorityDigest) {
        if (!/^release1_[A-Za-z0-9_-]{43}$/.test(options.builtInAuthorityDigest)) {
          throw new Error(FAILED);
        }
        digest.update("fixed-release\0").update(options.builtInAuthorityDigest).update("\0");
      }
      for (const service of services.sort((left, right) =>
        left.manifest.id.localeCompare(right.manifest.id),
      )) {
        digest.update("service\0").update(service.manifest.id).update("\0");
        digest.update(canonicalJson(service.manifest)).update("\0");
        // An approval change is a new authority revision.
        digest.update(canonicalJson(service.extension ?? null)).update("\0");
      }
      for (const [id, schema] of [...integrationSchemas].sort(([left], [right]) =>
        left.localeCompare(right),
      )) {
        digest
          .update("integration\0")
          .update(id)
          .update("\0")
          .update(canonicalJson(schema))
          .update("\0");
      }
      for (const retired of retiredServices)
        digest
          .update("retired\0")
          .update(retired.serviceId)
          .update("\0")
          .update(retired.repository)
          .update("\0");
      const snapshot: TrustedConfigurationAuthoritySnapshot = {
        revisionId: `authority1_${digest.digest("base64url")}`,
        services,
        integrationSchemas,
        integrationProblems: integrations.problems,
        retiredServices,
      };
      deepFreeze(snapshot);
      return snapshot;
    } catch {
      throw new Error(FAILED);
    }
  };
}
