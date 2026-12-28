import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as sdk from "../api/account-sessions-sdk";
import { useSession } from "../auth/useSession";
import type { MutationHookOptions } from "./mutationErrorDisplay";
import { expectedOwner, personalWrite } from "./personalWrite";

/**
 * The root of every session list. Each sign-in has an entry under it, because
 * the list marks the session it was read with.
 */
export const ACCOUNT_SESSIONS_QUERY_KEY = "account-sessions";

/** Where the account is signed in, newest first. Always read anew: any device can change it. */
export function useAccountSessions() {
  const { data: session } = useSession();
  const ownerId = session?.user?.id ?? null;
  return useQuery({
    queryKey: [ACCOUNT_SESSIONS_QUERY_KEY, ownerId, session?.session?.id ?? null],
    queryFn: ({ signal }) =>
      sdk
        .listAccountSessions({ ...expectedOwner(ownerId), signal })
        .then(sdk.unwrapAccountSessionResponse)
        .then((r) => r.sessions),
    enabled: ownerId !== null,
    staleTime: 0,
  });
}

/** Retire pre-mutation reads before acquiring the authoritative post-mutation list. */
export function useRefreshAccountSessions() {
  const queryClient = useQueryClient();
  return async () => {
    await queryClient.cancelQueries({ queryKey: [ACCOUNT_SESSIONS_QUERY_KEY] });
    await queryClient.invalidateQueries({ queryKey: [ACCOUNT_SESSIONS_QUERY_KEY] });
  };
}

/** Ends one other session of the account; the one in use ends by signing out. */
export function useEndAccountSession(options: MutationHookOptions = {}) {
  const owner = useSession().data?.user?.id;
  const refresh = useRefreshAccountSessions();
  return useMutation({
    ...options,
    ...personalWrite,
    mutationFn: (id: string) =>
      sdk.endAccountSession(id, expectedOwner(owner)).then(sdk.unwrapAccountSessionResponse),
    onSuccess: refresh,
  });
}

/** Ends every session of the account except the one in use. */
export function useEndOtherAccountSessions(options: MutationHookOptions = {}) {
  const owner = useSession().data?.user?.id;
  const refresh = useRefreshAccountSessions();
  return useMutation({
    ...options,
    ...personalWrite,
    mutationFn: () =>
      sdk.endOtherAccountSessions(expectedOwner(owner)).then(sdk.unwrapAccountSessionResponse),
    onSuccess: refresh,
  });
}
