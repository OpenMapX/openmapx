import type { LoadedIntegration } from "@openmapx/integration-framework";
import { integrationFileDigests } from "../integration-files";
import { localOrLink } from "./provider-policy";
import {
  type RemoteBinding,
  type RemoteOwner,
  remoteBindingsSchema,
  resolveRemoteBinding,
} from "./remote-service-binding";

// A setup generation cannot adopt an approval made for its replacement.
// Capture the parent decision only after discovery verified the child.
type ReadOwner = (
  extensionId: string,
  integrationId: string,
) => { version: string; revision: string } | null;
let read: ReadOwner | undefined;
export function setRemoteOwnerResolver(reader: ReadOwner | undefined) {
  read = reader;
}
const owners = new WeakMap<object, RemoteOwner>();
export function captureRemoteOwner(owner: LoadedIntegration, extensionId?: string | null) {
  if (extensionId === undefined || owner.isBuiltIn) return;
  const { runtimeDataSources, dataSources, version } = owner.manifest;
  if (!runtimeDataSources && !dataSources?.length) return;
  const files = integrationFileDigests(owner.directory);
  if (!files?.size) return;
  // Only an explicit null in the verified host inventory denotes a standalone archive.
  const identity =
    extensionId === null
      ? version && !runtimeDataSources && { version, revision: "standalone" }
      : read?.(extensionId, owner.id);
  if (!identity) return;
  const properties = owner.manifest.configSchema?.properties ?? {};
  const urlKeys = Object.entries(properties).flatMap(([key, field]) =>
    field &&
    typeof field === "object" &&
    "format" in field &&
    field.format === "url" &&
    !("x-openmapx-secret" in field && field["x-openmapx-secret"])
      ? [key]
      : [],
  );
  owners.set(owner, {
    extensionId,
    integrationId: owner.id,
    ...identity,
    files: [...files.entries()],
    urlKeys,
    staticSources: runtimeDataSources
      ? undefined
      : (dataSources ?? [])
          .filter(
            (ds) =>
              !localOrLink(owner, ds) &&
              ds.endUserExposure !== "direct" &&
              (!ds.credentialOwner || ds.credentialOwner === "none") &&
              !ds.cookies,
          )
          .map((ds) => ds.sourceId),
  });
}

export function configuredBindings(raw: unknown, integrations: readonly LoadedIntegration[]) {
  const result = new Map<LoadedIntegration, RemoteBinding>();
  const parsed = remoteBindingsSchema.safeParse(raw);
  if (!parsed.success) return result;
  for (const spec of parsed.data) {
    const owner = integrations.find((item) => item.id === spec.integrationId);
    if (!owner) continue;
    const installed = owners.get(owner);
    if (!installed) continue;
    if (installed.extensionId !== null) {
      const current = read?.(installed.extensionId, owner.id);
      if (current?.revision !== installed.revision || current.version !== installed.version)
        continue;
    }
    const binding = resolveRemoteBinding(installed, spec, owner.config);
    if (!binding) continue;
    if (
      binding.spec.schemaVersion === 2 &&
      Object.values(owner.resolvedServices ?? {}).some(
        (service) =>
          service.enabled && URL.parse(service.url)?.origin === new URL(binding.base).origin,
      )
    )
      continue;
    result.set(owner, binding);
  }
  return result;
}
