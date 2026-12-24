"use client";

import CheckIcon from "@mui/icons-material/Check";
import ContentCopyIcon from "@mui/icons-material/ContentCopy";
import IconButton from "@mui/material/IconButton";
import Tooltip from "@mui/material/Tooltip";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { BottomNotice } from "@/components/ui/BottomNotice";
import { useTransientFlag } from "@/hooks/useTimers";
import { transitionFor } from "@/integration-api/runtime/theme";

export const copyActionSx = {
  "& .copy-btn": { opacity: 0 },
  "&:hover .copy-btn, &:focus-within .copy-btn": { opacity: 1 },
  "@media (hover: none), (pointer: coarse)": { "& .copy-btn": { opacity: 1 } },
};

export function PlaceCopyButton({ value, label }: { value: string; label?: string }) {
  const t = useTranslations("common");
  const tm = useTranslations("mapContextMenu");
  const [copied, markCopied] = useTransientFlag(2000);
  const [failed, setFailed] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFailed(false);
      markCopied();
    } catch {
      setFailed(true);
    }
  }
  return (
    <>
      <Tooltip title={copied && !failed ? t("copied") : (label ?? t("copy"))}>
        <IconButton
          className="copy-btn"
          size="small"
          onClick={copy}
          sx={{ flexShrink: 0, transition: transitionFor("opacity") }}
        >
          {copied && !failed ? (
            <CheckIcon fontSize="small" />
          ) : (
            <ContentCopyIcon fontSize="small" />
          )}
        </IconButton>
      </Tooltip>
      <BottomNotice
        open={failed}
        onClose={() => setFailed(false)}
        autoHideDuration={2500}
        message={tm("copyFailed")}
      />
    </>
  );
}
