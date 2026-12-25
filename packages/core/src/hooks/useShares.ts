import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as sdk from "../api/sharing-sdk";
import { useSession } from "../auth/useSession";
import type { CreateShareInput, ListGrant, OwnerShare } from "../types/share";
import type { MutationHookOptions } from "./mutationErrorDisplay";
import { expectedOwner, personalWrite } from "./personalWrite";

/** The root of everything an account shares or has been given; each account has entries under it. */
export const SHARES_QUERY_KEY = "shares";

function useOwnerId() {
  return useSession().data?.user?.id ?? null;
}

/**
 * What the caller shares. The entry is keyed by its owner, so after a sign-out
 * or an account switch the next person never sees the previous owner's links.
 */
function useOwnerSharing<T>(enabled: boolean, select: (sharing: sdk.OwnerSharing) => T) {
  const ownerId = useOwnerId();
  return useQuery({
    queryKey: [SHARES_QUERY_KEY, ownerId],
    queryFn: ({ signal }) =>
      sdk.listOwnerShares({ ...expectedOwner(ownerId), signal }).then(sdk.unwrapSharingResponse),
    enabled: enabled && ownerId !== null,
    staleTime: 30_000,
    select,
  });
}

const selectShares = (sharing: sdk.OwnerSharing) => sharing.shares;
const selectGrants = (sharing: sdk.OwnerSharing) => sharing.grants;

/** The caller's share links and invitations. */
export function useShares(enabled = true) {
  return useOwnerSharing(enabled, selectShares);
}

/** The accounts that can read the caller's lists. */
export function useListGrants(enabled = true) {
  return useOwnerSharing(enabled, selectGrants);
}

/** The lists other accounts share with the caller. */
export function useReceivedLists() {
  const ownerId = useOwnerId();
  return useQuery({
    queryKey: [SHARES_QUERY_KEY, ownerId, "received"],
    queryFn: ({ signal }) =>
      sdk
        .listReceivedLists({ ...expectedOwner(ownerId), signal })
        .then(sdk.unwrapSharingResponse)
        .then((r) => r.lists),
    enabled: ownerId !== null,
    staleTime: 30_000,
  });
}

/** The places of a list another account shares with the caller; null once it no longer does. */
export function useReceivedListPlaces(listId: string | null) {
  const ownerId = useOwnerId();
  return useQuery({
    queryKey: [SHARES_QUERY_KEY, ownerId, "received", listId],
    queryFn: async ({ signal }) => {
      const response = await sdk.listReceivedListPlaces(listId ?? "", {
        ...expectedOwner(ownerId),
        signal,
      });
      return response.status === 404 ? null : sdk.unwrapSharingResponse(response).places;
    },
    enabled: ownerId !== null && listId !== null,
    staleTime: 30_000,
  });
}

/**
 * The lists someone else can read: through an unexpired link, live or a
 * snapshot, or with their account. Undefined until both are known.
 */
export function sharedListIds(
  shares: readonly OwnerShare[] | undefined,
  grants: readonly ListGrant[] | undefined,
  now = Date.now(),
): ReadonlySet<string> | undefined {
  if (!shares || !grants) return undefined;
  return new Set([
    ...shares.flatMap((share) =>
      share.targetType === "list" &&
      share.targetId &&
      (share.expiresAt === null || Date.parse(share.expiresAt) > now)
        ? [share.targetId]
        : [],
    ),
    ...grants.map((grant) => grant.listId),
  ]);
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

/** Accept an invitation to another account's list; resolves with that list's id. */
export function useAcceptListInvite(options: MutationHookOptions = {}) {
  const owner = useSession().data?.user?.id;
  const refresh = useRefreshShares();
  return useMutation({
    ...options,
    ...personalWrite,
    mutationFn: (token: string) =>
      sdk.acceptListInvite({ token }, expectedOwner(owner)).then(sdk.unwrapSharingResponse),
    onSuccess: refresh,
  });
}

/** End an account's access to a list, as the list's owner or as that account. */
export function useRevokeListGrant(options: MutationHookOptions = {}) {
  const owner = useSession().data?.user?.id;
  const refresh = useRefreshShares();
  return useMutation({
    ...options,
    ...personalWrite,
    mutationFn: (id: string) =>
      sdk.revokeListGrant(id, expectedOwner(owner)).then(sdk.unwrapSharingResponse),
    onSuccess: refresh,
  });
}
