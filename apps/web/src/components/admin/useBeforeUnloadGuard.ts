"use client";

import { type RefObject, useEffect } from "react";
import { consumeAdminDocumentExitAllowance } from "@/lib/admin/adminDocumentExit";
import type { AdminDraftStore } from "@/lib/admin/adminDraftStore";

export function useBeforeUnloadGuard(
  store: AdminDraftStore,
  pending: RefObject<{ resolve: (choice: boolean) => void } | null>,
): void {
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (consumeAdminDocumentExitAllowance() || !store.dirty) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      pending.current?.resolve(false);
    };
  }, [store, pending]);
}
