"use client";

import Box from "@mui/material/Box";
import FormControlLabel from "@mui/material/FormControlLabel";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Switch from "@mui/material/Switch";
import Typography from "@mui/material/Typography";
import { useNavigationStore, useSettingsStore } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { NlpCloudPreference } from "@/components/settings/NlpCloudPreference";
import { haptics, hapticsSupported, isHapticsEnabled, setHapticsEnabled } from "@/lib/haptics";
import { useNavigationMutations } from "@/lib/mobile/useNavigationMutations";
import {
  setOfflineSavedPlacesEnabled,
  useOfflineSavedPlacesEnabled,
} from "@/lib/offlineSavedPlaces";
import { useHydrated } from "@/lib/useHydrated";

export function PreferencesClient() {
  const t = useTranslations("settings");
  const hydrated = useHydrated();
  const [hapticsOverride, setHapticsOn] = useState<boolean | null>(null);
  const hapticsOn = hapticsOverride ?? (hydrated ? isHapticsEnabled() : true);
  const supported = hydrated ? hapticsSupported() : true;

  const voiceEnabled = useNavigationStore((s) => s.voiceEnabled);
  const keepScreenOn = useNavigationStore((s) => s.keepScreenOn);
  // Through the navigation mutations, so a change made here during an
  // installed-app trip reaches the native session too.
  const { toggleVoice, toggleKeepScreenOn } = useNavigationMutations();
  const searchHistoryEnabled = useSettingsStore((s) => s.searchHistoryEnabled);
  const setSearchHistoryEnabled = useSettingsStore((s) => s.setSearchHistoryEnabled);
  const rememberMapView = useSettingsStore((s) => s.rememberMapView);
  const setRememberMapView = useSettingsStore((s) => s.setRememberMapView);
  const offlineSavedPlaces = useOfflineSavedPlacesEnabled();
  const showLocalScript = useSettingsStore((s) => s.showLocalScript);
  const setShowLocalScript = useSettingsStore((s) => s.setShowLocalScript);

  const handleToggle = (next: boolean) => {
    setHapticsOn(next);
    setHapticsEnabled(next);
    if (next) haptics.success(); // let the user feel what they just enabled
  };

  return (
    <Stack spacing={3}>
      <Box>
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {t("preferencesDescription")}
        </Typography>
      </Box>

      <Paper variant="outlined" sx={{ p: 2, borderRadius: 2 }}>
        <Stack spacing={2}>
          <FormControlLabel
            control={
              <Switch
                checked={searchHistoryEnabled}
                onChange={(e) => setSearchHistoryEnabled(e.target.checked)}
              />
            }
            label={
              <Stack spacing={0.5}>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                  {t("searchHistory")}
                </Typography>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  {t("searchHistoryHint")}
                </Typography>
              </Stack>
            }
            sx={{ alignItems: "flex-start", m: 0 }}
          />
          <FormControlLabel
            control={
              <Switch
                checked={rememberMapView}
                onChange={(e) => setRememberMapView(e.target.checked)}
              />
            }
            label={
              <Stack spacing={0.5}>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                  {t("rememberMapView")}
                </Typography>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  {t("rememberMapViewHint")}
                </Typography>
              </Stack>
            }
            sx={{ alignItems: "flex-start", m: 0 }}
          />
          <FormControlLabel
            control={
              <Switch
                checked={offlineSavedPlaces}
                onChange={(e) => setOfflineSavedPlacesEnabled(e.target.checked)}
              />
            }
            label={
              <Stack spacing={0.5}>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                  {t("offlineSavedPlaces")}
                </Typography>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  {t("offlineSavedPlacesHint")}
                </Typography>
              </Stack>
            }
            sx={{ alignItems: "flex-start", m: 0 }}
          />
          <FormControlLabel
            control={
              <Switch
                checked={showLocalScript}
                onChange={(e) => setShowLocalScript(e.target.checked)}
              />
            }
            label={
              <Stack spacing={0.5}>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                  {t("showLocalScript")}
                </Typography>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  {t("showLocalScriptHint")}
                </Typography>
              </Stack>
            }
            sx={{ alignItems: "flex-start", m: 0 }}
          />
          <FormControlLabel
            control={
              <Switch
                checked={hapticsOn && supported}
                disabled={!supported}
                onChange={(e) => handleToggle(e.target.checked)}
              />
            }
            label={
              <Stack spacing={0.5}>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                  {t("haptics")}
                </Typography>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  {supported ? t("hapticsDescription") : t("hapticsUnsupported")}
                </Typography>
              </Stack>
            }
            sx={{ alignItems: "flex-start", m: 0 }}
          />

          <FormControlLabel
            control={<Switch checked={voiceEnabled} onChange={() => void toggleVoice()} />}
            label={
              <Stack spacing={0.5}>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                  {t("voiceGuidance")}
                </Typography>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  {t("voiceGuidanceDescription")}
                </Typography>
              </Stack>
            }
            sx={{ alignItems: "flex-start", m: 0 }}
          />

          <FormControlLabel
            control={<Switch checked={keepScreenOn} onChange={() => void toggleKeepScreenOn()} />}
            label={
              <Stack spacing={0.5}>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                  {t("keepScreenOn")}
                </Typography>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  {t("keepScreenOnDescription")}
                </Typography>
              </Stack>
            }
            sx={{ alignItems: "flex-start", m: 0 }}
          />
          <NlpCloudPreference compact />
        </Stack>
      </Paper>
    </Stack>
  );
}
