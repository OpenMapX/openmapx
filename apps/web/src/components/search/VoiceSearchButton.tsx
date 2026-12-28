"use client";

import MicIcon from "@mui/icons-material/Mic";
import Alert from "@mui/material/Alert";
import IconButton from "@mui/material/IconButton";
import { useTranslations } from "next-intl";
import { type Ref, useImperativeHandle } from "react";
import { BottomNotice } from "@/components/ui/BottomNotice";
import { shellFeatureBoundary } from "@/lib/mobile/mobileShellEnvironment";
import { useVoiceSearch } from "./useVoiceSearch";

export interface VoiceSearchHandle {
  cancel(): void;
}

export interface VoiceSearchButtonProps {
  ref?: Ref<VoiceSearchHandle>;
  onStart?: () => void;
  /**
   * Called as dictation produces text. `isFinal` marks the terminal result of
   * an utterance — the caller typically fills the query on every call and
   * submits when `isFinal` is true.
   */
  onResult: (transcript: string, isFinal: boolean) => void;
}

/**
 * Microphone button using native on-device input in a capable shell and the
 * Web Speech API in the browser. The browser path renders
 * nothing until the browser is confirmed to expose SpeechRecognition (resolved
 * in an effect, not during render, so the first client render matches the
 * server — which has no `window` — and avoids a hydration mismatch; the button
 * appears immediately after mount). Dictation is reported through `onResult`.
 */
export function VoiceSearchButton({ onResult, onStart, ref }: VoiceSearchButtonProps) {
  const t = useTranslations("search");
  // Browser capture remains forbidden in the shell, even before negotiation.
  const allowBrowserMicrophone = shellFeatureBoundary().microphone;
  const {
    available,
    listening,
    voiceError,
    clearVoiceError,
    toggleVoiceSearch,
    cancelVoiceSearch,
  } = useVoiceSearch(onResult, { allowBrowserMicrophone });
  useImperativeHandle(ref, () => ({ cancel: cancelVoiceSearch }));

  if (!available) return null;

  return (
    <>
      <IconButton
        size="small"
        onClick={() => {
          if (!listening) onStart?.();
          toggleVoiceSearch();
        }}
        onMouseDown={(e) => e.preventDefault()}
        aria-label={t("voiceSearchAriaLabel")}
        aria-pressed={listening}
      >
        <MicIcon sx={{ color: listening ? "error.main" : "text.secondary" }} />
      </IconButton>

      <BottomNotice open={voiceError !== null} autoHideDuration={6000} onClose={clearVoiceError}>
        <Alert severity="warning" variant="filled" onClose={clearVoiceError} sx={{ width: "100%" }}>
          {voiceError}
        </Alert>
      </BottomNotice>
    </>
  );
}
