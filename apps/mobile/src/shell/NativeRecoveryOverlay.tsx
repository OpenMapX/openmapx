import { nativeApplicationVersion } from "expo-application";
import { type ReactElement, useEffect, useState } from "react";
import {
  ActivityIndicator,
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type { MobileLocale } from "../../config/nativeCopy";
import { buildDiagnosticExport } from "../diagnostics/exportDiagnostics";
import { selectedConfig } from "../instances/instances";
import { getDatabase } from "../storage/database";
import { SessionRepository } from "../storage/SessionRepository";
import { BUTTON_SHAPE, useNativePalette } from "./nativeTheme";
import { actionsFor, type ShellAction, type ShellState } from "./ShellState";
import { type ShellCopyKey, shellCopy } from "./shellCopy";
import { SCROLL_SAFE_AREA, topBarInset } from "./systemBars";

/**
 * The native explanation for the states the page cannot render itself.
 *
 * Every one of these is a moment where the user needs to know what is still
 * happening — guidance running behind a dead page, tracking stopped by a
 * force-stop, permission removed underneath a trip. None of them is an
 * opportunity to build a second map: the buttons come from `ShellState`, so a
 * state cannot quietly grow a navigation control.
 *
 * Text scales with the system font and every control is a labelled button,
 * because these screens appear exactly when the user is least able to read
 * carefully.
 */

const styles = StyleSheet.create({
  fill: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  content: { padding: 24, paddingBottom: 40, flexGrow: 1, justifyContent: "center" },
  title: { fontSize: 21, fontWeight: "600", marginBottom: 12 },
  body: { fontSize: 16, lineHeight: 23, marginBottom: 24 },
  preview: { fontSize: 14, marginBottom: 16, fontVariant: ["tabular-nums"] },
  primary: {
    minHeight: 48,
    borderRadius: BUTTON_SHAPE.borderRadius,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 20,
    paddingVertical: 12,
    marginBottom: 12,
  },
  primaryLabel: { fontSize: 16, fontWeight: BUTTON_SHAPE.labelWeight },
  secondary: {
    minHeight: 48,
    borderRadius: BUTTON_SHAPE.borderRadius,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 20,
    paddingVertical: 12,
    marginBottom: 12,
  },
  secondaryLabel: { fontSize: 16, fontWeight: BUTTON_SHAPE.labelWeight },
});

const COPY: Partial<Record<ShellState["kind"], { title: ShellCopyKey; body: ShellCopyKey }>> = {
  "load-error": { title: "loadErrorTitle", body: "loadErrorBody" },
  "offline-navigating": { title: "offlineNavigatingTitle", body: "offlineNavigatingBody" },
  "corrupt-session": { title: "corruptSessionTitle", body: "corruptSessionBody" },
  "permission-lost": { title: "permissionLostTitle", body: "permissionLostBody" },
  "resume-offer": { title: "resumeTitle", body: "resumeBody" },
  "fatal-config": { title: "fatalConfigTitle", body: "fatalConfigBody" },
};

const ACTION_LABELS: Record<ShellAction, ShellCopyKey> = {
  retry: "retry",
  "review-diagnostics": "reviewDiagnostics",
  "open-network-settings": "openNetworkSettings",
  resume: "resume",
  end: "end",
  dismiss: "dismiss",
  "open-app-settings": "openAppSettings",
};

/** The first action is the one the user most likely wants; the rest are equals. */
const TEST_IDS: Record<ShellAction, string> = {
  retry: "shell-action-retry",
  "review-diagnostics": "shell-action-review-diagnostics",
  "open-network-settings": "shell-action-network-settings",
  resume: "shell-action-resume",
  end: "shell-action-end",
  dismiss: "shell-action-dismiss",
  "open-app-settings": "shell-action-app-settings",
};

export interface NativeRecoveryOverlayProps {
  offlineReady?: boolean;
  locale: MobileLocale;
  state: ShellState;
  onAction: (action: Exclude<ShellAction, "review-diagnostics">) => void;
}

export function NativeRecoveryOverlay({
  locale,
  offlineReady,
  state,
  onAction,
}: NativeRecoveryOverlayProps): ReactElement | null {
  const palette = useNativePalette();
  const [expanded, setExpanded] = useState(false);
  const copy = COPY[state.kind];
  // `loading` and `web` have nothing to say, and saying nothing is the point.
  if (!copy) return null;

  const actions = actionsFor(state);
  const showMap =
    offlineReady && (state.kind === "load-error" || state.kind === "offline-navigating");
  if (showMap && !expanded) {
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: 12,
          paddingVertical: 6,
          gap: 12,
          backgroundColor: palette.background,
        }}
      >
        <Pressable
          accessibilityRole="button"
          onPress={() => setExpanded(true)}
          style={{ flex: 1, paddingVertical: 12 }}
        >
          <Text style={{ color: palette.secondaryLabel }}>
            {shellCopy(locale, "offlineOptions")}
          </Text>
        </Pressable>
        {actions.map(
          (action) =>
            (action === "retry" || action === "end") && (
              <Pressable
                key={action}
                accessibilityRole="button"
                onPress={() => onAction(action)}
                testID={TEST_IDS[action]}
                style={{ flexShrink: 1, paddingVertical: 12 }}
              >
                <Text style={{ color: palette.accent, fontWeight: "600" }}>
                  {shellCopy(locale, ACTION_LABELS[action])}
                </Text>
              </Pressable>
            ),
        )}
      </View>
    );
  }
  const offlineHint =
    state.kind === "load-error" && state.offline
      ? shellCopy(locale, "offlineBody")
      : shellCopy(locale, copy.body);

  return (
    <View
      style={[styles.fill, { backgroundColor: palette.background }]}
      testID={`shell-state-${state.kind}`}
    >
      <ScrollView
        contentContainerStyle={[styles.content, { paddingTop: 24 + topBarInset() }]}
        {...SCROLL_SAFE_AREA}
      >
        <Text accessibilityRole="header" style={[styles.title, { color: palette.title }]}>
          {shellCopy(
            locale,
            state.kind === "load-error" && state.offline ? "offlineTitle" : copy.title,
          )}
        </Text>
        <Text style={[styles.body, { color: palette.body }]}>{offlineHint}</Text>
        {showMap && (
          <RecoveryButton
            label={shellCopy(locale, "backToMap")}
            testID="shell-action-map"
            onPress={() => setExpanded(false)}
          />
        )}
        {actions.map((action, index) =>
          action === "review-diagnostics" ? (
            <DiagnosticReview key={state.kind} locale={locale} screen={state.kind} />
          ) : (
            <RecoveryButton
              key={action}
              label={shellCopy(locale, ACTION_LABELS[action])}
              testID={TEST_IDS[action]}
              primary={index === 0}
              onPress={() => onAction(action)}
            />
          ),
        )}
      </ScrollView>
    </View>
  );
}

function RecoveryButton({
  label,
  testID,
  primary,
  onPress,
}: {
  label: string;
  testID: string;
  primary?: boolean;
  onPress(): void;
}) {
  const palette = useNativePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={
        primary
          ? [styles.primary, { backgroundColor: palette.accent }]
          : [styles.secondary, { borderColor: palette.outline }]
      }
      testID={testID}
    >
      <Text
        style={
          primary
            ? [styles.primaryLabel, { color: palette.onAccent }]
            : [styles.secondaryLabel, { color: palette.secondaryLabel }]
        }
      >
        {label}
      </Text>
    </Pressable>
  );
}

function DiagnosticReview({
  locale,
  screen,
}: {
  locale: MobileLocale;
  screen: ShellState["kind"];
}) {
  const palette = useNativePalette();
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<ShellCopyKey>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!message || Platform.OS !== "android") return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      setMessage(undefined);
      return true;
    });
    return () => subscription.remove();
  }, [message]);

  async function review() {
    setBusy(true);
    setError(undefined);
    try {
      // The app may have failed before navigation was ready. The shared
      // connection can still read diagnostics without loading a trip.
      const repository = new SessionRepository(
        await getDatabase(),
        (await selectedConfig()).webOrigin,
      );
      const report = buildDiagnosticExport(await repository.listDiagnostics(), {
        screen,
        platform: Platform.OS,
        appVersion: nativeApplicationVersion,
      });
      setMessage(JSON.stringify(report, null, 2));
    } catch {
      setError("diagnosticsReadError");
    } finally {
      setBusy(false);
    }
  }

  async function share() {
    if (!message) return;
    setBusy(true);
    setMessage(undefined);
    try {
      // Hand over exactly the text the user saw. No temporary file, grant,
      // upload or assumption that opening the chooser means delivery.
      await Share.share({ message });
    } catch {
      setError("diagnosticsShareError");
    } finally {
      setBusy(false);
    }
  }

  if (busy) return <ActivityIndicator color={palette.accent} />;

  if (message)
    return (
      <View>
        <Text style={[styles.body, { color: palette.body }]}>
          {shellCopy(locale, "diagnosticsExplanation")}
        </Text>
        <Text testID="diagnostics-preview" style={[styles.preview, { color: palette.title }]}>
          {message}
        </Text>
        <RecoveryButton
          testID="diagnostics-share"
          label={shellCopy(locale, "shareDiagnostics")}
          onPress={share}
        />
        <RecoveryButton
          testID="diagnostics-close"
          label={shellCopy(locale, "closeDiagnostics")}
          onPress={() => setMessage(undefined)}
        />
      </View>
    );

  return (
    <View>
      {error ? (
        <Text
          testID="diagnostics-error"
          accessibilityRole="alert"
          style={[styles.body, { color: palette.body }]}
        >
          {shellCopy(locale, error)}
        </Text>
      ) : null}
      <RecoveryButton
        testID={TEST_IDS["review-diagnostics"]}
        label={shellCopy(locale, ACTION_LABELS["review-diagnostics"])}
        onPress={review}
      />
    </View>
  );
}
