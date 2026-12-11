/**
 * Whose data this device may show and write right now: the user id when
 * signed in; `null` once the server has answered that there is no session
 * (signed out, expired or revoked; a 401 counts); `undefined` while that is
 * unknown because the lookup is still pending or failed without an answer
 * (offline, server unreachable). Only `null` proves nobody is signed in.
 */
export function sessionOwner(state: {
  data?: { user?: { id?: string } | null } | null;
  isPending?: boolean;
  error?: unknown;
}): string | null | undefined {
  const userId = state.data?.user?.id;
  if (userId) return userId;
  if (state.isPending) return undefined;
  if (state.error && (state.error as { status?: unknown }).status !== 401) return undefined;
  return null;
}
