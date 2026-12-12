import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as sdk from "../api/sharing-sdk";
import { useSession } from "../auth/useSession";
import type { CreateShareInput, OwnerShare } from "../types/share";
import type { MutationHookOptions } from "./mutationErrorDisplay";
import { expectedOwner, personalWrite } from "./personalWrite";

/** The root of every owner's share-link list; each owner has an entry under it. */
export const SHARES_QUERY_KEY = "shares";

/**
 * The caller's share links. The entry is keyed by its owner, so after a sign-out
 * or an account switch the next person never sees the previous owner's links.
 */
export function useShares(enabled = true) {
  const { data: session } = useSession();
  const ownerId = session?.user?.id ?? null;
  return useQuery({
    queryKey: [SHARES_QUERY_KEY, ownerId],
    queryFn: ({ signal }) =>
      sdk
        .listOwnerShares({ ...expectedOwner(ownerId), signal })
        .then(sdk.unwrapSharingResponse)
        .then((r) => r.shares),
    enabled: enabled && ownerId !== null,
    staleTime: 30_000,
  });
}

/**
 * The lists a share link currently exposes: any unexpired link, live or a
 * snapshot, makes its list shared. Undefined until the links are known.
 */
export function sharedListIds(
  shares: readonly OwnerShare[] | undefined,
  now = Date.now(),
): ReadonlySet<string> | undefined {
  if (!shares) return undefined;
  return new Set(
    shares.flatMap((share) =>
      share.targetType === "list" &&
      share.targetId &&
      (share.expiresAt === null || Date.parse(share.expiresAt) > now)
        ? [share.targetId]
        : [],
    ),
  );
}

/** Retire pre-mutation reads before acquiring the authoritative post-mutation list. */
function useRefreshShares() {
  const queryClient = useQueryClient();
  return async () => {
    await queryClient.cancelQueries({ queryKey: [SHARES_QUERY_KEY] });
    await queryClient.invalidateQueries({ queryKey: [SHARES_QUERY_KEY] });
  };
}

export function useCreateShare(options: MutationHookOptions = {}) {
  const owner = useSession().data?.user?.id;
  const refresh = useRefreshShares();
  return useMutation({
    ...options,
    ...personalWrite,
    mutationFn: (input: CreateShareInput) =>
      sdk.createShare(input, expectedOwner(owner)).then(sdk.unwrapSharingResponse),
    onSuccess: refresh,
  });
}

export function useRotateShare(options: MutationHookOptions = {}) {
  const owner = useSession().data?.user?.id;
  const refresh = useRefreshShares();
  return useMutation({
    ...options,
    ...personalWrite,
    mutationFn: (id: string) =>
      sdk.rotateShareToken(id, expectedOwner(owner)).then(sdk.unwrapSharingResponse),
    onSuccess: refresh,
  });
}

export function useRevokeShare(options: MutationHookOptions = {}) {
  const owner = useSession().data?.user?.id;
  const refresh = useRefreshShares();
  return useMutation({
    ...options,
    ...personalWrite,
    mutationFn: (id: string) =>
      sdk.revokeShare(id, expectedOwner(owner)).then(sdk.unwrapSharingResponse),
    onSuccess: refresh,
  });
}
