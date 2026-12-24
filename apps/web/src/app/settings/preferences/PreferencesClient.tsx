"use client";

import Box from "@mui/material/Box";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useNavigationStore } from "@openmapx/core";
import { useTranslations } from "next-intl";
import {
  HapticsPreference,
  MapPreferences,
  SearchPreferences,
} from "@/components/settings/Preferences";
import { Section, SwitchRow } from "@/components/settings/settingsPrimitives";
import { useNavigationMutations } from "@/lib/mobile/useNavigationMutations";

export function PreferencesClient() {
  const t = useTranslations("settings");
  const voiceEnabled = useNavigationStore((s) => s.voiceEnabled);
  const keepScreenOn = useNavigationStore((s) => s.keepScreenOn);
  // Through the navigation mutations, so a change made here during an
  // installed-app trip reaches the native session too.
  const { toggleVoice, toggleKeepScreenOn } = useNavigationMutations();
  return (
    <Stack spacing={3}>
      <Box>
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {t("preferencesDescription")}
        </Typography>
      </Box>

      <Paper variant="outlined">
        <Section title={t("appearance")}>
          <HapticsPreference />
        </Section>
        <MapPreferences />
        <Section title={t("navigation")}>
          <SwitchRow
            label={t("voiceGuidance")}
            description={t("voiceGuidanceDescription")}
            checked={voiceEnabled}
            onChange={() => void toggleVoice()}
          />
          <SwitchRow
            label={t("keepScreenOn")}
            description={t("keepScreenOnDescription")}
            checked={keepScreenOn}
            onChange={() => void toggleKeepScreenOn()}
          />
        </Section>
        <SearchPreferences />
      </Paper>
    </Stack>
  );
}
