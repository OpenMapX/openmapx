"use client";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { useEmailText } from "@/lib/accountEmail";
import { type AccountAdminError, useAccountAction } from "@/lib/admin/accountAdmin";
import { AdminReauthenticationDialog } from "./AdminReauthenticationDialog";

/**
 * Changes an account's role once the administrator has confirmed it with a new
 * sign-in. The caller renders `confirmation`.
 */
export function useRoleChange(
  user: { id: string; name: string; email: string; role?: string | null },
  onError?: (error: AccountAdminError) => void,
) {
  const t = useTranslations("adminUsers");
  const emailText = useEmailText();
  const [requested, setRequested] = useState<string | null>(null);
  const change = useAccountAction(user.id, { onError });
  const account = { name: user.name, email: emailText(user.email, user.id) };
  return {
    request: setRequested,
    isPending: change.isPending,
    error: change.error,
    confirmation: requested && (
      <AdminReauthenticationDialog
        purpose="user.role.change"
        targetId={user.id}
        summary={
          requested === "admin"
            ? t("grantAdministratorRole", account)
            : t("removeAdministratorRole", account)
        }
        onCompleted={([proof]) => {
          setRequested(null);
          if (!proof) return;
          change.mutate((client) =>
            client.changeRole(user.id, requested, user.role ?? "user", proof),
          );
        }}
        onClose={() => setRequested(null)}
      />
    ),
  };
}
