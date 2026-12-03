"use client";

import type { ApiClient } from "@openmapx/core";
import * as sdk from "@openmapx/core/api-admin-sdk";
import type {
  AdminExtensionCatalogQuery,
  AdminExtensionInstallRequest,
  AdminExtensionPreviewRequest,
} from "@openmapx/core/api-contracts";
import {
  type QueryClient,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useActivityClient } from "@/components/admin/activity/activityQueries";
import { useAdminJobRegistration } from "@/lib/admin/adminJobEffects";
import {
  EXTENSION_RESOLUTION_TIMEOUT_MS,
  type ExtensionAdministrationClient,
  extensionAdminQueries,
  extensionOrThrow,
  invalidateExtensionAdministration,
} from "@/lib/admin/extensionAdmin";

export function useExtensionCatalog(params: AdminExtensionCatalogQuery) {
  const { client, apiUrl } = useActivityClient();
  return useQuery(extensionAdminQueries(client, apiUrl).catalog(params));
}
export function useInstalledExtensions({ enabled = true }: { enabled?: boolean } = {}) {
  const { client, apiUrl } = useActivityClient();
  return useQuery({ ...extensionAdminQueries(client, apiUrl).installed(), enabled });
}
export function useExtensionSources() {
  const { client, apiUrl } = useActivityClient();
  return useQuery(extensionAdminQueries(client, apiUrl).sources());
}
/** The data uninstalled extensions left on this server. */
export function useRetainedExtensions({ enabled = true }: { enabled?: boolean } = {}) {
  const { client, apiUrl } = useActivityClient();
  return useQuery({ ...extensionAdminQueries(client, apiUrl).retained(), enabled });
}
type RemovalOperation = "extension" | "source" | "data";
// View/observer disposal must not release an executing request. Each QueryClient
// has its own ephemeral owners; weak keys do not retain disposed client instances.
const removalOwners = new WeakMap<QueryClient, Set<string>>();
function acquireRemoval(
  qc: QueryClient,
  apiUrl: string,
  operation: RemovalOperation,
  target: string,
) {
  let owners = removalOwners.get(qc);
  if (!owners) {
    owners = new Set();
    removalOwners.set(qc, owners);
  }
  const key = JSON.stringify([apiUrl, operation, target]);
  if (owners.has(key)) throw new Error("Removal already pending for this target");
  owners.add(key);
  return () => {
    owners.delete(key);
    if (!owners.size) removalOwners.delete(qc);
  };
}

/**
 * For a request whose variables hold the settings an administrator entered,
 * secrets included: sent at once or failed while offline, never paused (a
 * paused mutation is what the offline cache would store), and dropped from
 * the cache as soon as nothing observes it. Its key keeps it out of the
 * offline cache in any state.
 */
const CARRIES_ENTERED_SETTINGS = { networkMode: "always", gcTime: 0 } as const;

function useExtensionWrite<T extends object, V = void>(
  run: (client: ApiClient, values: V) => Promise<T>,
  binding?: ExtensionAdministrationClient,
  removal?: { operation: RemovalOperation; target: (values: V) => string },
) {
  const local = useActivityClient();
  const { client, apiUrl } = binding ?? local;
  const qc = useQueryClient();
  const register = useAdminJobRegistration();
  return useMutation({
    mutationKey: removal
      ? ["extension-removal", apiUrl, removal.operation]
      : ["extension-write", apiUrl],
    retry: false,
    ...(removal ? {} : CARRIES_ENTERED_SETTINGS),
    mutationFn: async (values: V) => {
      // Essential effects capture execution ownership here and survive view disposal.
      // Acquire synchronously, before request construction/acquisition. A stale UI
      // or another observer cannot send a second request or release the first owner.
      const release = removal
        ? acquireRemoval(qc, apiUrl, removal.operation, removal.target(values))
        : undefined;
      try {
        const result = await run(client, values);
        if ("jobId" in result && typeof result.jobId === "string")
          register({
            client,
            apiUrl,
            jobId: result.jobId,
            onSettled: () => invalidateExtensionAdministration(qc, apiUrl, "components"),
          });
        else await invalidateExtensionAdministration(qc, apiUrl, "snapshot");
        return result;
      } finally {
        release?.();
      }
    },
  });
}
const options = (client: ApiClient) => ({ client, timeoutMs: EXTENSION_RESOLUTION_TIMEOUT_MS });
export function useInstallExtension(binding?: ExtensionAdministrationClient) {
  return useExtensionWrite(
    (client, body: AdminExtensionInstallRequest) =>
      extensionOrThrow(sdk.installAdminExtension(body, options(client))),
    binding,
  );
}
export function usePreviewExtensionInstall(binding?: ExtensionAdministrationClient) {
  const local = useActivityClient();
  const { client, apiUrl } = binding ?? local;
  return useMutation({
    mutationKey: ["extension-preview", apiUrl],
    retry: false,
    mutationFn: (body: AdminExtensionPreviewRequest) =>
      extensionOrThrow(sdk.previewAdminExtensionInstall(body, options(client))),
  });
}
export function useUpdateExtension(binding?: ExtensionAdministrationClient) {
  return useExtensionWrite(
    (
      client,
      request: {
        id: string;
        confirmation?: string;
        settings?: Record<string, string>;
        /** Absent means the server's default: back up before the update changes anything. */
        backup?: boolean;
      },
    ) => {
      const { id, ...body } = request;
      return extensionOrThrow(
        sdk.updateAdminExtension(
          id,
          Object.keys(body).length > 0 ? body : undefined,
          options(client),
        ),
      );
    },
    binding,
  );
}
/** The `config[]` entries of an installed extension, with each non-secret value. */
export function useExtensionSettings(id: string, { enabled = true }: { enabled?: boolean } = {}) {
  const { client, apiUrl } = useActivityClient();
  return useQuery({ ...extensionAdminQueries(client, apiUrl).settings(id), enabled });
}
/**
 * Stores the values entered for an installed extension. `idempotencyKey`
 * names one submission: a retry of the same values sends the same key, and a
 * changed value needs a new one, or the server refuses the reuse.
 */
export function useUpdateExtensionSettings(binding?: ExtensionAdministrationClient) {
  const local = useActivityClient();
  const { client, apiUrl } = binding ?? local;
  const qc = useQueryClient();
  const register = useAdminJobRegistration();
  return useMutation({
    mutationKey: ["extension-write", apiUrl, "settings"],
    retry: false,
    ...CARRIES_ENTERED_SETTINGS,
    mutationFn: async (request: {
      id: string;
      values: Record<string, string>;
      idempotencyKey: string;
    }) => {
      const result = await extensionOrThrow(
        sdk.updateAdminExtensionSettings(
          request.id,
          { values: request.values },
          { "idempotency-key": request.idempotencyKey },
          options(client),
        ),
      );
      for (const jobId of result.jobIds)
        register({
          client,
          apiUrl,
          jobId,
          onSettled: () => invalidateExtensionAdministration(qc, apiUrl, "components"),
        });
      await invalidateExtensionAdministration(qc, apiUrl, "snapshot");
      return result;
    },
  });
}
/** The MutationCache outlives tab observers. Select all removal scopes so raw
 * identity changes are reflected immediately, independently of cache notifications.
 */
function useExtensionRemoval<T extends object, V = string>(
  operation: RemovalOperation,
  run: (client: ApiClient, values: V) => Promise<T>,
  target: (values: V) => string = (values) => values as string,
) {
  const { apiUrl } = useActivityClient();
  const pending = useMutationState({
    filters: { mutationKey: ["extension-removal"], status: "pending" },
    select: (mutation) =>
      [
        mutation.options.mutationKey?.[1],
        mutation.options.mutationKey?.[2],
        mutation.state.variables,
      ] as const,
  });
  const mutation = useExtensionWrite(run, undefined, { operation, target });
  return {
    ...mutation,
    isPendingFor: (id: string) =>
      pending.some(
        ([origin, kind, value]) =>
          origin === apiUrl && kind === operation && target(value as V) === id,
      ),
  };
}
/** Uninstalls an extension with the data choice the administrator made. */
export function useRemoveExtension() {
  return useExtensionRemoval(
    "extension",
    (client, request: { id: string; data: "keep" | "remove" }) =>
      extensionOrThrow(
        sdk.removeAdminExtension(request.id, { data: request.data }, options(client)),
      ),
    (request) => request.id,
  );
}
/** Deletes the data an uninstalled extension left behind. */
export function usePurgeExtensionData() {
  return useExtensionRemoval("data", (client, id) =>
    extensionOrThrow(sdk.purgeAdminExtension(id, undefined, options(client))),
  );
}
export function useEnableExtension() {
  return useExtensionWrite((client, request: { id: string; acknowledgeAdvisory?: string }) =>
    extensionOrThrow(
      sdk.enableAdminExtension(
        request.id,
        request.acknowledgeAdvisory
          ? { acknowledgeAdvisory: request.acknowledgeAdvisory }
          : undefined,
        options(client),
      ),
    ),
  );
}
export function useDisableExtension() {
  return useExtensionWrite((client, id: string) =>
    extensionOrThrow(sdk.disableAdminExtension(id, undefined, options(client))),
  );
}
export function useSetExtensionPrereleases() {
  return useExtensionWrite((client, request: { id: string; show: boolean }) =>
    extensionOrThrow(
      sdk.setAdminExtensionPrereleases(request.id, { show: request.show }, options(client)),
    ),
  );
}
/**
 * Saves `extensions.catalogSource` through the settings route the Settings
 * page uses; the store then reads the chosen catalogue.
 */
export function useSaveCatalogSource() {
  const { client, apiUrl } = useActivityClient();
  const qc = useQueryClient();
  return useMutation({
    mutationKey: ["extension-catalog-source", apiUrl],
    retry: false,
    mutationFn: async (mode: "latest" | "pinned") => {
      await extensionOrThrow(
        sdk.updateAdminSettings({ "extensions.catalogSource": mode }, options(client)),
      );
      await Promise.all([
        invalidateExtensionAdministration(qc, apiUrl, "snapshot"),
        qc.invalidateQueries({ queryKey: ["admin", "settings", apiUrl] }),
      ]);
    },
  });
}
export function useRefreshExtensionCatalog() {
  return useExtensionWrite((client) =>
    extensionOrThrow(sdk.refreshAdminExtensionCatalog(undefined, options(client))),
  );
}
export function useAddExtensionSource() {
  return useExtensionWrite((client, body: Parameters<typeof sdk.addAdminExtensionSource>[0]) =>
    extensionOrThrow(sdk.addAdminExtensionSource(body, options(client))),
  );
}
export function useRemoveExtensionSource() {
  return useExtensionRemoval("source", (client, url) =>
    extensionOrThrow(sdk.removeAdminExtensionSource({ url }, options(client))),
  );
}
