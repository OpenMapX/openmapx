import { createHash } from "node:crypto";
import type {
  ExtensionConfigEntry,
  ExtensionConfigTarget,
  ExtensionManifest,
} from "@openmapx/extension-contracts/extension";
import { planDatabaseRoles } from "@openmapx/extension-contracts/service";
import type { AdminExtensionInstallPreview as Preview } from "../api/contracts/extension-admin/preview";
import type { HostExtensionInspections } from "../api/contracts/extension-host";
import { communityServiceManifestProblems } from "./community-manifest";
import { schemaProperties } from "./config-resolver";
import { describeGrants } from "./sandbox-policy";
import { computeServiceSecurityRating } from "./security-rating";
import type { ServiceManifest } from "./types";

/**
 * Canonical JSON with object keys in code-unit order, so the fingerprint is
 * the same whatever collation the runtime's locale gives `localeCompare`.
 */
export function fingerprintJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(fingerprintJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, child]) => `${JSON.stringify(key)}:${fingerprintJson(child)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

export function extensionHostPorts(manifest: ServiceManifest) {
  return (manifest.exposure?.hostPorts ?? []).map((port) => ({
    host: port.host,
    container: port.container,
    protocol: port.protocol ?? "tcp",
    // Must match the community default in renderServiceSnippet.
    bindAddress: port.bindAddress ?? "127.0.0.1",
  }));
}

export function requiredKeys(schema: Record<string, unknown> | undefined): string[] {
  return Array.isArray(schema?.required)
    ? schema.required.filter((key): key is string => typeof key === "string")
    : [];
}

/** A component target split into its kind, component id and key; null for a capability. */
export function componentTarget(
  target: ExtensionConfigTarget,
): { kind: "service" | "integration"; id: string; key: string } | null {
  if ("capability" in target) return null;
  const separator = target.component.indexOf(":");
  return {
    kind: target.component.startsWith("service:") ? "service" : "integration",
    id: target.component.slice(separator + 1),
    key: target.key,
  };
}

/**
 * A non-secret, non-generated entry with `default: ""` is optional: left unset
 * it stores no row and is not projected onto its targets, so each target's own
 * default applies.
 */
export function isOptionalConfigEntry(entry: ExtensionConfigEntry): boolean {
  return entry.secret !== true && entry.generated !== true && entry.default === "";
}

/** Services that start during installation must already have a source for each required setting. */
export function extensionServiceSettingProblems(
  manifest: ExtensionManifest,
  services: ReadonlyMap<string, ServiceManifest>,
  serviceIds: readonly string[],
): string[] {
  const covered = new Map<string, Set<string>>();
  for (const entry of manifest.config ?? []) {
    if (isOptionalConfigEntry(entry)) continue;
    for (const target of entry.targets) {
      const component = componentTarget(target);
      if (component?.kind !== "service") continue;
      const keys = covered.get(component.id) ?? new Set<string>();
      keys.add(component.key);
      covered.set(component.id, keys);
    }
  }
  const problems: string[] = [];
  for (const id of serviceIds) {
    const schema = services.get(id)?.configSchema;
    const defined = schemaProperties(schema);
    for (const key of requiredKeys(schema)) {
      const hasSchemaDefault = defined[key]?.default !== undefined && defined[key]?.default !== "";
      if (hasSchemaDefault || (defined[key] && covered.get(id)?.has(key))) continue;
      problems.push(
        `Service "${id}" requires "${key}", which no config entry of the extension sets`,
      );
    }
  }
  return problems;
}

/** The host can also supply the optional services selected for this install. */
export function entryRequired(
  manifest: ExtensionManifest,
  entry: ExtensionConfigEntry,
  services: ReadonlyMap<string, ServiceManifest>,
  selected?: ReadonlySet<string>,
): boolean {
  if (entry.generated === true || entry.default !== undefined) return false;
  const requiredServices = new Set(
    (manifest.services ?? [])
      .filter((component) => !component.optional || selected?.has(component.service))
      .map((component) => component.service),
  );
  return entry.targets.some((target) => {
    const component = componentTarget(target);
    return (
      component?.kind === "service" &&
      requiredServices.has(component.id) &&
      requiredKeys(services.get(component.id)?.configSchema as Record<string, unknown>).includes(
        component.key,
      )
    );
  });
}

export function hostOwnsSetting(entry: Pick<ExtensionConfigEntry, "targets">) {
  return entry.targets.some((t) => "capability" in t || t.component.startsWith("service:"));
}

/** A generated key retained for existing data keeps its owner while undeclared. */
export function extensionSettingUpdateProblem(
  previous: ExtensionManifest | null,
  next: ExtensionManifest,
  retainedIntegrationKeys: ReadonlySet<string> = new Set(),
) {
  const before = new Map(previous?.config?.map((entry) => [entry.key, entry]));
  for (const entry of next.config ?? []) {
    const old = before.get(entry.key);
    if (
      old
        ? (old.generated === true) !== (entry.generated === true) ||
          hostOwnsSetting(old) !== hostOwnsSetting(entry)
        : retainedIntegrationKeys.has(entry.key) && (!entry.generated || hostOwnsSetting(entry))
    ) {
      return `Setting "${entry.key}" cannot change whether it is generated or managed on the host. The extension author must introduce a new key and, if the old value is needed, read both keys in a transition release.`;
    }
  }
  return null;
}

/** What a human must or may enter, for the review. */
export function describeExtensionSettings(
  manifest: ExtensionManifest,
  services: ReadonlyMap<string, ServiceManifest>,
  stored: ReadonlySet<string>,
  selected?: ReadonlySet<string>,
): Array<{
  key: string;
  secret: boolean;
  generated: boolean;
  required: boolean;
  hasValue: boolean;
  targets: ExtensionConfigTarget[];
}> {
  return (manifest.config ?? []).map((entry) => ({
    key: entry.key,
    secret: entry.secret === true,
    generated: entry.generated === true,
    required: entryRequired(manifest, entry, services, selected),
    hasValue: stored.has(entry.key),
    targets: entry.targets,
  }));
}

type Source = {
  manifest: ExtensionManifest;
  sourceUrl?: string;
  sourceTrust: Preview["sourceTrust"];
  catalogUrl?: string;
};

export function extensionReviewIdentity({ manifest, sourceTrust, sourceUrl, catalogUrl }: Source) {
  return createHash("sha256")
    .update(fingerprintJson({ manifest, sourceTrust, sourceUrl, catalogUrl }))
    .digest("hex");
}

/** Bind each observation to a declared component exactly once. */
export function checkedExtensionInspections(source: Source, input: HostExtensionInspections) {
  const { manifest } = source;
  const rejected = new Error("Extension inspections do not match the resolved extension");
  if (input.identity !== extensionReviewIdentity(source)) throw rejected;
  const declared = manifest.services ?? [];
  const repositories = new Map(input.repositories.map((repo) => [repo.url, repo]));
  const integrations = new Map(input.integrations.map((entry) => [entry.id, entry]));
  if (
    repositories.size !== input.repositories.length ||
    repositories.size !== new Set(declared.map((s) => s.repo)).size ||
    integrations.size !== input.integrations.length ||
    integrations.size !== (manifest.integrations ?? []).length
  )
    throw rejected;
  for (const entry of manifest.integrations ?? []) {
    if (integrations.get(entry.id)?.sha256 !== entry.sha256) throw rejected;
  }
  const inspected = new Map<
    string,
    { manifest: ServiceManifest; commit: string; optional: boolean }
  >();
  for (const component of declared) {
    const repo = repositories.get(component.repo);
    const service = repo?.services.find((s) => s.manifest.id === component.service);
    if (
      !repo ||
      !service ||
      (component.ref && /^[a-f0-9]{40}$/.test(component.ref) && component.ref !== repo.commit) ||
      communityServiceManifestProblems(service.manifest).length
    )
      throw rejected;
    inspected.set(component.service, {
      manifest: service.manifest as unknown as ServiceManifest,
      commit: repo.commit,
      optional: component.optional === true,
    });
  }
  for (const repo of repositories.values()) {
    const paths = new Set(
      repo.services.flatMap(
        (s) =>
          inspected
            .get(String(s.manifest.id))
            ?.manifest.requests?.hostPaths?.map((path) => path.source) ?? [],
      ),
    );
    if (
      repo.services.length !== declared.filter((s) => s.repo === repo.url).length ||
      repo.missingHostPaths.some((path) => !paths.has(path))
    )
      throw rejected;
  }
  return { inspected, integrations, repositories };
}

/** The review fields determined by inspected bytes, independent of instance state. */
export function extensionReviewComponents(
  inspected: ReadonlyMap<string, { manifest: ServiceManifest; commit: string; optional: boolean }>,
  integrations: ReadonlyMap<string, Preview["integrations"][number]>,
  inspections: ReadonlyMap<string, { missingHostPaths: string[] | null }>,
) {
  const services = [...inspected]
    .map(([id, { manifest, commit, optional }]) => {
      const grants = describeGrants(manifest);
      return {
        id,
        name: manifest.name,
        version: manifest.version,
        optional,
        repositoryCommit: commit,
        imageDigest: manifest.container.digest ?? "",
        hostPorts: extensionHostPorts(manifest),
        grants: grants.map((grant) => ({
          id: grant.id,
          kind: grant.kind,
          ...(grant.subject === undefined ? {} : { subject: grant.subject }),
          risk: grant.risk,
        })),
        securityRating: computeServiceSecurityRating(manifest, grants),
      };
    })
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const integrationList = [...integrations.values()]
    .map(({ id, sha256, backend, web }) => ({ id, sha256, backend, web }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const code = {
    backend: integrationList.some((integration) => integration.backend),
    web: integrationList.some((integration) => integration.web),
  };
  const manifests = new Map([...inspected].map(([id, { manifest }]) => [id, manifest]));
  const databaseRoles = planDatabaseRoles([...manifests.values()]).roles.map((role) => ({
    name: role.name,
    serviceIds: [...role.serviceIds],
    createSchemas: [...role.createSchemas],
    searchPath: [...role.searchPath],
  }));
  const missingHostPaths = [
    ...new Set(
      [...inspections.values()].flatMap((inspection) => inspection.missingHostPaths ?? []),
    ),
  ].sort();

  return { code, integrations: integrationList, services, databaseRoles, missingHostPaths };
}

export function extensionReviewFingerprint(
  { manifest, sourceTrust, sourceUrl, catalogUrl }: Source,
  {
    code,
    integrations,
    services,
    databaseRoles,
    missingHostPaths,
    providedCapabilities,
    settings,
  }: Pick<
    Preview,
    | "code"
    | "integrations"
    | "services"
    | "databaseRoles"
    | "missingHostPaths"
    | "providedCapabilities"
    | "settings"
  >,
) {
  return createHash("sha256")
    .update(
      fingerprintJson({
        manifest,
        sourceTrust,
        sourceUrl: sourceUrl ?? null,
        catalogUrl,
        code,
        integrations,
        services,
        databaseRoles,
        missingHostPaths,
        providedCapabilities,
        settings: settings.map(({ key, secret, generated, required, targets }) => ({
          key,
          secret,
          generated,
          required,
          targets,
        })),
      }),
    )
    .digest("hex");
}
