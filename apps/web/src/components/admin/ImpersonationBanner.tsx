"use client";

import WarningIcon from "@mui/icons-material/Warning";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import { authClient, useSession } from "@openmapx/core";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useCallback, useState } from "react";
import { useEmailText } from "@/lib/accountEmail";

export function ImpersonationBanner() {
  const t = useTranslations("impersonation");
  const emailText = useEmailText();
  const { data: session } = useSession();
  const router = useRouter();
  const [stopping, setStopping] = useState(false);

  const stopImpersonating = useCallback(async () => {
    setStopping(true);
    try {
      await authClient.admin.stopImpersonating();
      router.refresh();
      router.push("/admin/users");
    } catch {
      setStopping(false);
    }
  }, [router]);

  if (!session?.session?.impersonatedBy) return null;

  return (
    <>
      <Alert
        severity="warning"
        icon={<WarningIcon />}
        sx={{
          borderRadius: 0,
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          zIndex: 9999,
          boxSizing: "border-box",
          height: "calc(48px + var(--omx-safe-top))",
          pt: "calc(6px + var(--omx-safe-top))",
          "& .MuiAlert-message": {
            display: "flex",
            alignItems: "center",
            gap: 1,
            width: "100%",
          },
        }}
        action={
          <Button
            color="inherit"
            size="small"
            variant="outlined"
            disabled={stopping}
            onClick={stopImpersonating}
            sx={{ whiteSpace: "nowrap" }}
          >
            {t("stopImpersonating")}
          </Button>
        }
      >
        {t.rich("impersonating", {
          name: session.user.name,
          email: emailText(session.user.email, session.user.id),
          strong: (chunks) => <strong>{chunks}</strong>,
        })}
      </Alert>
      {/* Spacer to push page content below the fixed banner */}
      <div style={{ height: "calc(48px + var(--omx-safe-top))" }} />
    </>
  );
}
