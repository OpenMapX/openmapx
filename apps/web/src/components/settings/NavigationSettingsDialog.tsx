"use client";

import DialogContent from "@mui/material/DialogContent";
import { useNavigationStore, useSettingsStore } from "@openmapx/core";
import type { VoiceTiming } from "@openmapx/core/navigation";
import { useLocale, useTranslations } from "next-intl";
import { BottomNotice } from "@/components/ui/BottomNotice";
import Dialog from "@/components/ui/Dialog";
import { DialogHeader } from "@/components/ui/DialogHeader";
import {
  mobileFullScreenDialogPaperSx,
  useFullScreenOnMobile,
} from "@/integration-api/runtime/useFullScreenOnMobile";
import { useMobileRuntime } from "@/lib/mobile/useMobileRuntime";
import { useRoadAvoidance } from "@/lib/navigation/trip/useRoadAvoidance";
import { speakOnce, useAvailableVoices } from "@/lib/navigation/useNavigationVoice";
import { ActionRow, ChoiceRow, Section, SwitchRow } from "./settingsPrimitives";

const VOICE_TIMING_OPTIONS: { value: VoiceTiming; labelKey: string }[] = [
  { value: "early", labelKey: "voiceTimingEarly" },
  { value: "normal", labelKey: "voiceTimingNormal" },
  { value: "late", labelKey: "voiceTimingLate" },
];

export function NavigationSettingsDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const tn = useTranslations("navigationSettings");
  const ts = useTranslations("settings");
  const tnav = useTranslations("navigation");
  const locale = useLocale();
  const fullScreen = useFullScreenOnMobile();
  const voices = useAvailableVoices();

  const voiceEnabled = useNavigationStore((s) => s.voiceEnabled);
  const { features } = useMobileRuntime();
  const toggleVoice = useNavigationStore((s) => s.toggleVoice);
  const toggleKeepScreenOn = useNavigationStore((s) => s.toggleKeepScreenOn);
  const setVoiceTiming = useSettingsStore((s) => s.setVoiceGuidanceTiming);
  const keepScreenOn = useNavigationStore((s) => s.keepScreenOn);

  const voiceGuidanceTiming = useSettingsStore((s) => s.voiceGuidanceTiming);
  const voiceName = useSettingsStore((s) => s.voiceName);
  const setVoiceName = useSettingsStore((s) => s.setVoiceName);
  const speedCameraAlerts = useSettingsStore((s) => s.speedCameraAlerts);
  const setSpeedCameraAlerts = useSettingsStore((s) => s.setSpeedCameraAlerts);
  const incidentAlerts = useSettingsStore((s) => s.incidentAlerts);
  const setIncidentAlerts = useSettingsStore((s) => s.setIncidentAlerts);
  const avoidIncidents = useSettingsStore((s) => s.avoidIncidents);
  const setAvoidIncidents = useSettingsStore((s) => s.setAvoidIncidents);
  const fasterRoutes = useSettingsStore((s) => s.fasterRoutes);
  const setFasterRoutes = useSettingsStore((s) => s.setFasterRoutes);
  const autoSwitchFasterRoutes = useSettingsStore((s) => s.autoSwitchFasterRoutes);
  const setAutoSwitchFasterRoutes = useSettingsStore((s) => s.setAutoSwitchFasterRoutes);
  const mapNorthUp = useSettingsStore((s) => s.mapNorthUp);
  const setMapNorthUp = useSettingsStore((s) => s.setMapNorthUp);

  const { choice, failed, dismissFailure } = useRoadAvoidance();
  const avoidanceRow = (option: Parameters<typeof choice>[0], label: string) => {
    const { avoided, changing, disabled, change } = choice(option);
    return (
      <SwitchRow
        label={label}
        description={changing ? tnav("rerouting") : undefined}
        checked={avoided}
        disabled={disabled}
        onChange={(avoid) => void change(avoid)}
      />
    );
  };

  return (
    <>
      <Dialog
        open={open}
        onClose={onClose}
        maxWidth="xs"
        fullWidth
        fullScreen={fullScreen}
        slotProps={{ paper: { sx: mobileFullScreenDialogPaperSx } }}
      >
        <DialogHeader title={tn("title")} onClose={onClose} />
        <DialogContent dividers sx={{ px: 0, pt: 0 }}>
          <Section title={tn("sectionVoice")}>
            <SwitchRow label={tn("voiceGuidance")} checked={voiceEnabled} onChange={toggleVoice} />
            <ChoiceRow
              label={ts("voiceGuidanceTiming")}
              value={voiceGuidanceTiming}
              choices={VOICE_TIMING_OPTIONS.map((o) => ({ value: o.value, label: ts(o.labelKey) }))}
              onChange={setVoiceTiming}
            />
            {/* The installed app speaks with the voice of the phone. */}
            {features.browserSpeech && (
              <>
                <ChoiceRow
                  label={tn("voice")}
                  value={voiceName ?? ""}
                  choices={[
                    { value: "", label: tn("voiceDefault") },
                    ...voices.map((v) => ({ value: v.name, label: `${v.name} (${v.lang})` })),
                  ]}
                  onChange={(next) => setVoiceName(next || null)}
                />
                <ActionRow
                  label={tn("voiceTest")}
                  onClick={() => speakOnce(tn("voiceTestSample"), locale, voiceName)}
                />
              </>
            )}
          </Section>

          <Section title={tn("sectionAlerts")}>
            <SwitchRow
              label={ts("incidentAlerts")}
              description={ts("incidentAlertsHint")}
              checked={incidentAlerts}
              onChange={setIncidentAlerts}
            />
            <SwitchRow
              label={ts("speedCameraAlerts")}
              description={ts("speedCameraAlertsHint")}
              checked={speedCameraAlerts}
              onChange={setSpeedCameraAlerts}
            />
          </Section>

          <Section title={tn("sectionRouting")}>
            <SwitchRow
              label={tn("avoidClosures")}
              checked={avoidIncidents}
              onChange={setAvoidIncidents}
            />
            <SwitchRow
              label={tn("fasterRoutes")}
              description={tn("fasterRoutesHint")}
              checked={fasterRoutes}
              onChange={setFasterRoutes}
            />
            <SwitchRow
              label={tn("autoSwitchFasterRoutes")}
              description={tn("autoSwitchFasterRoutesHint")}
              checked={autoSwitchFasterRoutes}
              onChange={setAutoSwitchFasterRoutes}
            />
            {avoidanceRow("avoidHighways", tn("avoidMotorways"))}
            {avoidanceRow("avoidTolls", tn("avoidTolls"))}
            {avoidanceRow("avoidFerries", tn("avoidFerries"))}
          </Section>

          <Section title={tn("sectionDuringNav")}>
            <SwitchRow label={tn("mapNorthUp")} checked={mapNorthUp} onChange={setMapNorthUp} />
            <SwitchRow
              label={tnav("keepScreenOn")}
              checked={keepScreenOn}
              onChange={toggleKeepScreenOn}
            />
          </Section>
        </DialogContent>
      </Dialog>
      <BottomNotice
        open={failed}
        autoHideDuration={6000}
        onClose={dismissFailure}
        message={tn("routeNotChanged")}
      />
    </>
  );
}
