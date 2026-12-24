"use client";

import { useRevokeShare, useRotateShare } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";

type ShareLinkAction = "rotate" | "revoke";

/**
 * Replacing or deleting a shared link, after a question that names what it
 * shares: either cuts off everyone who has the link. `onDone` gets the new
 * token after a replacement and none after a deletion. A failure closes the
 * question, and the app's notice about failed changes reports it.
 */
export function useShareLinkActions(onDone: (id: string, token: string | null) => void) {
  const t = useTranslations("share");
  const [pending, setPending] = useState<{
    action: ShareLinkAction;
    id: string;
    name: string;
  } | null>(null);
  const rotateShare = useRotateShare();
  const revokeShare = useRevokeShare();

  const run = ({ action, id }: { action: ShareLinkAction; id: string }) => {
    const onSettled = () => setPending(null);
    if (action === "rotate") {
      rotateShare.mutate(id, { onSuccess: (result) => onDone(id, result.token), onSettled });
    } else {
      revokeShare.mutate(id, { onSuccess: () => onDone(id, null), onSettled });
    }
  };

  return {
    ask: (action: ShareLinkAction, id: string, name: string) => setPending({ action, id, name }),
    dialog: pending && (
      <ConfirmDialog
        open
        title={t(pending.action === "rotate" ? "rotateTitle" : "revokeTitle", {
          name: pending.name,
        })}
        message={t(pending.action === "rotate" ? "rotateWarning" : "revokeWarning")}
        confirmLabel={t(pending.action === "rotate" ? "rotateLink" : "revokeLink")}
        confirmColor="error"
        loading={rotateShare.isPending || revokeShare.isPending}
        onCancel={() => setPending(null)}
        onConfirm={() => run(pending)}
      />
    ),
  };
}
