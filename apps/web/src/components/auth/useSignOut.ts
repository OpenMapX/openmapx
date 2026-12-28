"use client";

import { ACCOUNT_SESSIONS_QUERY_KEY, authClient, SHARES_QUERY_KEY } from "@openmapx/core";
import {
  MANGROVE_KEYPAIR_QUERY_KEY,
  useKeypairStore,
  useMangroveSigner,
} from "@openmapx/mangrove-react";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { clearSignOutWebStorage } from "@/lib/signOutStorage";
import { waitMs } from "@/lib/timers";
import { useAuthNoticeStore } from "@/stores/authNoticeStore";

/** The session as the auth client knows it by now; React may not have rendered a change yet. */
const currentSessionId = (): string | undefined =>
  authClient.$store.atoms.session?.value?.data?.session?.id;

/** Signs out, wiping the review-signing keys first. Shared by every sign-out entry. */
export function useSignOut(): () => Promise<void> {
  const queryClient = useQueryClient();
  const signer = useMangroveSigner();
  return useCallback(async () => {
    const sessionId = currentSessionId();
    // Somebody else can sign in while this waits; their session and data stay.
    const replaced = () => {
      const currentId = currentSessionId();
      return !!currentId && currentId !== sessionId;
    };
    // Wipe the in-memory Mangrove keypair, its query-cached envelope and the
    // signer connection before the server answers. Someone who asked to sign
    // out may leave a shared computer without noticing that it failed, and
    // whoever comes next must not sign reviews with that key. Unlocking or
    // connecting again brings it back; the server keeps the encrypted envelope.
    useKeypairStore.getState().clear();
    queryClient.removeQueries({ queryKey: MANGROVE_KEYPAIR_QUERY_KEY });
    const revocation = signer.controller?.disconnect();
    if (revocation) {
      const controller = new AbortController();
      try {
        await Promise.race([revocation.catch(() => undefined), waitMs(500, controller.signal)]);
      } finally {
        controller.abort();
      }
    }
    if (replaced()) return;
    const signedOut = await authClient.signOut().then(
      ({ error }) => !error,
      () => false,
    );
    if (replaced()) return;
    if (!signedOut) {
      // The session can have ended another way by now. While it is open, a
      // review draft exists nowhere else.
      if (currentSessionId()) useAuthNoticeStore.getState().show({ kind: "sign-out-failed" });
      return;
    }
    useAuthNoticeStore.getState().clearSignOutFailed();
    // The share-link list names the owner's lists and routes, the session list
    // their devices; none of it stays behind.
    queryClient.removeQueries({ queryKey: [SHARES_QUERY_KEY] });
    queryClient.removeQueries({ queryKey: [ACCOUNT_SESSIONS_QUERY_KEY] });
    clearSignOutWebStorage();
  }, [queryClient, signer]);
}
