"use client";

import { createContext, useContext, useLayoutEffect, useSyncExternalStore } from "react";
import type { AdminDraftDiscardReason, AdminDraftOwner, AdminDraftStore } from "./adminDraftStore";

export const AdminDraftContext = createContext<AdminDraftStore | null>(null);

export type RequestAdminDraftExit = (
  message: string,
  reason?: AdminDraftDiscardReason,
) => Promise<boolean>;

export const AdminDraftExitContext = createContext<RequestAdminDraftExit | null>(null);

export function useBindAdminDraftOwner({ apiUrl, actorId, role }: AdminDraftOwner) {
  const store = useContext(AdminDraftContext);
  useLayoutEffect(() => {
    store?.bind({ apiUrl, actorId, role });
  }, [store, apiUrl, actorId, role]);
}

export function useAdminDraftExit() {
  const request = useContext(AdminDraftExitContext);
  return request ?? (() => Promise.resolve(true));
}

const noDirtyDrafts = () => 0;
const noopSubscribe = () => () => {};
const emptySnapshot = () => "none";

export function useAdminDraftCount() {
  const store = useContext(AdminDraftContext);
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.dirtyCount ?? noDirtyDrafts,
    noDirtyDrafts,
  );
}

/** Also fences accepted work when a confirmed session/role replacement retires drafts. */
export function useAdminDraftAuthority() {
  const store = useContext(AdminDraftContext);
  useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.authoritySnapshot ?? emptySnapshot,
    store?.authoritySnapshot ?? emptySnapshot,
  );
  return {
    present: !!store,
    owner: store?.authority,
    generation: store?.generation ?? 0,
    scopeKey: store?.scopeKey,
  };
}
