"use client";

import Alert from "@mui/material/Alert";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { BottomNotice } from "@/components/ui/BottomNotice";

export function OfflineNotice() {
  const t = useTranslations("offline");
  const [isOffline, setIsOffline] = useState(false);
  const [showOnline, setShowOnline] = useState(false);

  useEffect(() => {
    // Sync with actual connectivity on mount (navigator.onLine is not reactive)
    setIsOffline(!navigator.onLine);

    const handleOffline = () => {
      setIsOffline(true);
      setShowOnline(false);
    };
    const handleOnline = () => {
      setIsOffline(false);
      setShowOnline(true);
    };

    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);

    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, []);

  return (
    <>
      {/* Persistent offline notice — no auto-hide */}
      <BottomNotice persistent open={isOffline}>
        <Alert severity="warning" variant="filled" sx={{ width: "100%" }}>
          {t("youreOffline")}
        </Alert>
      </BottomNotice>

      {/* Transient back-online notice — auto-hides after 3s */}
      <BottomNotice open={showOnline} autoHideDuration={3000} onClose={() => setShowOnline(false)}>
        <Alert severity="success" variant="filled" sx={{ width: "100%" }}>
          {t("backOnline")}
        </Alert>
      </BottomNotice>
    </>
  );
}
