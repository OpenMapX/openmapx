import { PERSONAL_TIMELINE_QUERY_KEY } from "@openmapx/core";
import { defaultShouldDehydrateMutation, type QueryClient } from "@tanstack/react-query";

export function isPersonalTimelineMutationKey(key: readonly unknown[] | undefined): boolean {
  return key?.[0] === PERSONAL_TIMELINE_QUERY_KEY[0];
}

/**
 * Extension installs, updates and settings carry the settings an
 * administrator entered, secrets included, as their variables.
 */
export function isExtensionWriteMutationKey(key: readonly unknown[] | undefined): boolean {
  return key?.[0] === "extension-write";
}

export function shouldDehydrateOpenMapXMutation(
  mutation: Parameters<typeof defaultShouldDehydrateMutation>[0],
): boolean {
  return (
    mutation.options.mutationKey?.[0] !== "mangrovePrivate" &&
    !isPersonalTimelineMutationKey(mutation.options.mutationKey) &&
    !isExtensionWriteMutationKey(mutation.options.mutationKey) &&
    defaultShouldDehydrateMutation(mutation)
  );
}

/** Defense in depth for any restored cache not rejected by its buster. */
export function removePersonalTimelineMutations(queryClient: QueryClient): void {
  const mutationCache = queryClient.getMutationCache();
  for (const mutation of mutationCache.getAll()) {
    if (
      isPersonalTimelineMutationKey(mutation.options.mutationKey) ||
      isExtensionWriteMutationKey(mutation.options.mutationKey) ||
      mutation.options.mutationKey?.[0] === "mangrovePrivate"
    )
      mutationCache.remove(mutation);
  }
}
