"use client";

import MicIcon from "@mui/icons-material/Mic";
import Alert from "@mui/material/Alert";
import IconButton from "@mui/material/IconButton";
import Snackbar from "@mui/material/Snackbar";
import { useTranslations } from "next-intl";
import { shellFeatureBoundary } from "@/lib/mobile/mobileShellEnvironment";
import { useVoiceSearch } from "./useVoiceSearch";

export interface VoiceSearchButtonProps {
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
export function VoiceSearchButton({ onResult }: VoiceSearchButtonProps) {
  const t = useTranslations("search");
  // Browser capture remains forbidden in the shell, even before negotiation.
  const allowBrowserMicrophone = shellFeatureBoundary().microphone;
  const { available, listening, voiceError, clearVoiceError, toggleVoiceSearch } = useVoiceSearch(
    onResult,
    { allowBrowserMicrophone },
  );

  if (!available) return null;

  return (
    <>
      <IconButton
        size="small"
        onClick={toggleVoiceSearch}
        onMouseDown={(e) => e.preventDefault()}
        aria-label={t("voiceSearchAriaLabel")}
      >
        <MicIcon sx={{ fontSize: 22, color: listening ? "error.main" : "text.secondary" }} />
      </IconButton>

      <Snackbar
        open={voiceError !== null}
        autoHideDuration={6000}
        onClose={clearVoiceError}
        anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
      >
        <Alert severity="warning" variant="filled" onClose={clearVoiceError} sx={{ width: "100%" }}>
          {voiceError}
        </Alert>
      </Snackbar>
    </>
  );
}
