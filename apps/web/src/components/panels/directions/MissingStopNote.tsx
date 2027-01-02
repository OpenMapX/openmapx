"use client";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import { useTranslations } from "next-intl";

interface MissingStopNoteProps {
  text: string;
  /** The stop that was chosen before its field was typed in or emptied. */
  replacedLabel?: string;
  onKeepReplaced: () => void;
}

/** Stands in for the results while a stop has no place, with the way back to an earlier one. */
export function MissingStopNote({ text, replacedLabel, onKeepReplaced }: MissingStopNoteProps) {
  const t = useTranslations("directions");
  return (
    <Box sx={{ px: 2, py: 3, textAlign: "center" }}>
      <Typography variant="body2" sx={{ color: "text.secondary" }}>
        {text}
      </Typography>
      {replacedLabel && (
        <Button size="small" onClick={onKeepReplaced} sx={{ mt: 1 }}>
          {t("keepStop", { stop: replacedLabel })}
        </Button>
      )}
    </Box>
  );
}
