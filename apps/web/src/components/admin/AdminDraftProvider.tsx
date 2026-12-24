"use client";

import { authClient } from "@openmapx/core";
import { useTranslations } from "next-intl";
import {
  type PropsWithChildren,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { AdminDraftContext, AdminDraftExitContext } from "@/lib/admin/adminDraftContext";
import { type AdminDraftDiscardReason, AdminDraftStore } from "@/lib/admin/adminDraftStore";
import { AdminThemeProvider } from "./shared/AdminThemeProvider";
import { useBeforeUnloadGuard } from "./useBeforeUnloadGuard";

export function AdminDraftProvider({ children }: PropsWithChildren) {
  const t = useTranslations("adminDrafts");
  const [store] = useState(() => new AdminDraftStore());
  const [reason, setReason] = useState<string | null>(null);
  const pending = useRef<{
    resolve: (choice: boolean) => void;
    reason: AdminDraftDiscardReason;
  } | null>(null);
  const requestExit = useCallback(
    (message: string, reason: AdminDraftDiscardReason = "discard"): Promise<boolean> => {
      if (!store.dirty) return Promise.resolve(true);
      if (pending.current) return Promise.resolve(false);
      setReason(message);
      return new Promise((resolve) => {
        pending.current = { resolve, reason };
      });
    },
    [store],
  );
  const choose = (discard: boolean) => {
    if (discard) store.discard(undefined, undefined, pending.current?.reason);
    pending.current?.resolve(discard);
    pending.current = null;
    setReason(null);
  };
  useBeforeUnloadGuard(store, pending);
  return (
    <AdminDraftContext.Provider value={store}>
      <AdminDraftExitContext.Provider value={requestExit}>
        {children}
        {reason !== null && (
          <AdminThemeProvider>
            <ConfirmDialog
              open
              title={t("title")}
              message={
                <>
                  {reason} {t("ordinary")}{" "}
                  {pending.current?.reason === "reauthentication" && t("reauthentication")}
                </>
              }
              cancelLabel={t("stay")}
              confirmLabel={t("discard")}
              confirmColor="warning"
              onCancel={() => choose(false)}
              onConfirm={() => choose(true)}
            />
          </AdminThemeProvider>
        )}
      </AdminDraftExitContext.Provider>
    </AdminDraftContext.Provider>
  );
}

function AuthorityObserver() {
  const store = useContext(AdminDraftContext);
  const { apiUrl } = useEnv();
  const { data, isPending, error } = authClient.useSession();
  useLayoutEffect(() => {
    store?.setOrigin(apiUrl);
    store?.observeSession({ data, isPending, error });
  }, [store, apiUrl, data, isPending, error]);
  return null;
}

/** Must stay outside SessionAuthorityBoundary, including its pending refresh gate. */
export function AdminDraftRoot({ children }: PropsWithChildren) {
  return (
    <AdminDraftProvider>
      <AuthorityObserver />
      {children}
    </AdminDraftProvider>
  );
}
