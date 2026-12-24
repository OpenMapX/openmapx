"use client";

import { useSettingsStore } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { NlpCloudPreference } from "@/components/settings/NlpCloudPreference";
import { haptics, hapticsSupported, isHapticsEnabled, setHapticsEnabled } from "@/lib/haptics";
import {
  setOfflineSavedPlacesEnabled,
  useOfflineSavedPlacesEnabled,
} from "@/lib/offlineSavedPlaces";
import { useHydrated } from "@/lib/useHydrated";
import { Section, SwitchRow } from "./settingsPrimitives";

export function HapticsPreference() {
  const t = useTranslations("settings");
  const hydrated = useHydrated();
  const [hapticsOverride, setHapticsOn] = useState<boolean | null>(null);
  const hapticsOn = hapticsOverride ?? (hydrated ? isHapticsEnabled() : true);
  const supported = hydrated ? hapticsSupported() : true;

  const handleToggle = (next: boolean) => {
    setHapticsOn(next);
    setHapticsEnabled(next);
    if (next) haptics.success(); // let the user feel what they just enabled
  };

  return (
    <SwitchRow
      label={t("haptics")}
      description={supported ? t("hapticsDescription") : t("hapticsUnsupported")}
      checked={hapticsOn && supported}
      disabled={!supported}
      onChange={handleToggle}
    />
  );
}

export function MapPreferences() {
  const ts = useTranslations("settings");
  const rememberMapView = useSettingsStore((s) => s.rememberMapView);
  const setRememberMapView = useSettingsStore((s) => s.setRememberMapView);
  const offlineSavedPlaces = useOfflineSavedPlacesEnabled();
  const showLocalScript = useSettingsStore((s) => s.showLocalScript);
  const setShowLocalScript = useSettingsStore((s) => s.setShowLocalScript);
  return (
    <Section title={ts("mapSection")}>
      <SwitchRow
        label={ts("rememberMapView")}
        description={ts("rememberMapViewHint")}
        checked={rememberMapView}
        onChange={setRememberMapView}
      />
      <SwitchRow
        label={ts("offlineSavedPlaces")}
        description={ts("offlineSavedPlacesHint")}
        checked={offlineSavedPlaces}
        onChange={setOfflineSavedPlacesEnabled}
      />
      <SwitchRow
        label={ts("showLocalScript")}
        description={ts("showLocalScriptHint")}
        checked={showLocalScript}
        onChange={setShowLocalScript}
      />
    </Section>
  );
}

export function SearchPreferences() {
  const ts = useTranslations("settings");
  const aiSearchEnabled = useSettingsStore((s) => s.aiSearchEnabled);
  const setAiSearchEnabled = useSettingsStore((s) => s.setAiSearchEnabled);
  const searchHistoryEnabled = useSettingsStore((s) => s.searchHistoryEnabled);
  const setSearchHistoryEnabled = useSettingsStore((s) => s.setSearchHistoryEnabled);
  return (
    <Section title={ts("search")}>
      <SwitchRow
        label={ts("aiSearch")}
        description={ts("aiSearchHint")}
        checked={aiSearchEnabled}
        onChange={setAiSearchEnabled}
      />
      <NlpCloudPreference />
      <SwitchRow
        label={ts("searchHistory")}
        description={ts("searchHistoryHint")}
        checked={searchHistoryEnabled}
        onChange={setSearchHistoryEnabled}
      />
    </Section>
  );
}
