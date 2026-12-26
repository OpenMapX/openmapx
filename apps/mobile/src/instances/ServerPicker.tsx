import Constants from "expo-constants";
import { useEffect, useReducer, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import type { MobileLocale } from "../../config/nativeCopy";
import { probeInstance } from "../api/nativeApiClient";
import { getRuntimeConfig, type MobileRuntimeConfig } from "../config/runtimeConfig";
import { BUTTON_SHAPE, useNativePalette } from "../shell/nativeTheme";
import { type ShellCopyKey, shellCopy } from "../shell/shellCopy";
import { SCROLL_SAFE_AREA, topBarInset } from "../shell/systemBars";
import { getDatabase } from "../storage/database";
import { hostConflict, type Instance, listInstances, normalizeOrigin } from "./instances";
import { serverReducer } from "./serverReducer";

interface Props {
  config: MobileRuntimeConfig;
  locale: MobileLocale;
  /** Whether the list of servers lies over the page. */
  open: boolean;
  setOpen(open: boolean): void;
  clear(
    origin: string | null,
  ): Promise<
    | "cleared"
    | "removeTrip"
    | "clearFailed"
    | "pendingIntake"
    | "intakeUnavailable"
    | "cleanupFailed"
  >;
  select(
    origin: string,
    confirmedTrip?: string,
  ): Promise<
    | { sessionId: string }
    | "selected"
    | "intakeUnavailable"
    | "pendingIntake"
    | "cleanupFailed"
    | "activeTrip"
    | "hostConflict"
  >;
}

export function ServerPicker({ open, setOpen, ...props }: Props) {
  const palette = useNativePalette();
  return (
    <View
      style={{
        backgroundColor: palette.background,
        paddingTop: topBarInset() || Constants.statusBarHeight,
      }}
    >
      <Pressable
        accessibilityRole="button"
        testID="open-servers"
        style={styles.bar}
        onPress={() => setOpen(true)}
      >
        <Text numberOfLines={1} style={{ color: palette.title, flex: 1 }}>
          {new URL(props.config.webOrigin).host}
        </Text>
        <Text style={{ color: palette.accent, fontWeight: "600" }}>
          {shellCopy(props.locale, "servers")}
        </Text>
      </Pressable>
      {open && <ServerList {...props} close={() => setOpen(false)} />}
    </View>
  );
}

function ServerList({
  config,
  locale,
  select,
  clear,
  close,
}: Omit<Props, "open" | "setOpen"> & { close(): void }) {
  const defaultOrigin = getRuntimeConfig().webOrigin;
  const [rows, setRows] = useState<Instance[]>();
  const [state, dispatch] = useReducer(serverReducer, { step: "list" });
  const palette = useNativePalette();
  const copy = (key: ShellCopyKey) => shellCopy(locale, key);
  const back = () => (state.step === "list" ? close() : dispatch({ type: "back" }));
  useEffect(() => {
    void getDatabase()
      .then(listInstances)
      .then(setRows)
      .catch(() => dispatch({ type: "failed", error: "serverStorageError" }));
  }, []);
  useEffect(() => {
    if (state.step !== "checking") return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    let canceled = false;
    void probeInstance(state.origin, controller.signal)
      .catch(() => "unreachable" as const)
      .then((result) => {
        if (!canceled) dispatch({ type: "checked", origin: state.origin, result });
      });
    return () => {
      canceled = true;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [state]);

  function check(input: string) {
    const origin = normalizeOrigin(input, config.release);
    if (!origin) return dispatch({ type: "failed", error: "invalidServer" });
    if (hostConflict(origin, rows ?? []))
      return dispatch({ type: "failed", error: "hostConflict" });
    dispatch({ type: "check", origin });
  }
  async function choose(origin: string, confirmedTrip?: string) {
    if (origin === config.webOrigin) return close();
    dispatch({ type: "select", origin });
    try {
      const result = await select(origin, confirmedTrip);
      if (typeof result === "object")
        return dispatch({ type: "endTrip", origin, sessionId: result.sessionId });
      if (result !== "selected") dispatch({ type: "failed", error: result });
    } catch {
      dispatch({ type: "failed", error: "serverStorageError" });
    }
  }

  function confirmClear(origin: string | null) {
    const label = copy(origin === null ? "clearAllWebsiteData" : "removeServer");
    Alert.alert(
      origin ?? label,
      copy(origin === null ? "clearAllDisclosure" : "removeDisclosure"),
      [
        { text: copy("cancelServer"), style: "cancel" },
        {
          text: label,
          style: "destructive",
          onPress: () => {
            dispatch({ type: "select", origin: origin ?? config.webOrigin });
            void clear(origin)
              .then((result) => {
                if (result === "cleared") close();
                else dispatch({ type: "failed", error: result });
              })
              .catch(() => dispatch({ type: "failed", error: "clearFailed" }));
          },
        },
      ],
    );
  }

  const button = (label: ShellCopyKey, action: () => void) => (
    <Pressable
      accessibilityRole="button"
      onPress={action}
      style={[styles.button, { backgroundColor: palette.accent }]}
    >
      <Text style={{ color: palette.onAccent, fontSize: 16, fontWeight: BUTTON_SHAPE.labelWeight }}>
        {copy(label)}
      </Text>
    </Pressable>
  );
  const title =
    state.step === "endTrip"
      ? "endTripTitle"
      : state.step === "list" || state.step === "saving"
        ? "servers"
        : state.step === "confirm"
          ? "trustServer"
          : "addServer";
  return (
    <Modal presentationStyle="pageSheet" onRequestClose={back}>
      <ScrollView
        {...SCROLL_SAFE_AREA}
        keyboardShouldPersistTaps="handled"
        style={{ backgroundColor: palette.background }}
        contentContainerStyle={[styles.content, { paddingTop: 12 + topBarInset() }]}
      >
        {state.step !== "saving" && (
          <Pressable accessibilityRole="button" style={styles.close} onPress={back}>
            <Text style={{ color: palette.accent, fontSize: 16 }}>
              {copy(state.step === "list" ? "closeServers" : "cancelServer")}
            </Text>
          </Pressable>
        )}
        <Text accessibilityRole="header" style={[styles.title, { color: palette.title }]}>
          {copy(title)}
        </Text>
        {"error" in state && state.error && (
          <Text accessibilityRole="alert" style={[styles.body, { color: palette.title }]}>
            {copy(state.error)}
          </Text>
        )}
        {state.step === "list" && (
          <>
            {rows?.map((row) => {
              const selected = row.origin === config.webOrigin;
              return (
                <View key={row.origin} style={[styles.row, { borderColor: palette.outline }]}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => void choose(row.origin)}
                    style={styles.choice}
                  >
                    <View style={styles.rowLabel}>
                      <Text style={{ fontWeight: "600", color: palette.title, fontSize: 17 }}>
                        {row.label}
                      </Text>
                      <Text style={{ color: palette.body }}>{row.origin}</Text>
                    </View>
                    {selected && (
                      <Text style={{ color: palette.accent }}>{copy("selectedServer")}</Text>
                    )}
                  </Pressable>
                  {row.origin !== defaultOrigin && (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`${copy("removeServer")} ${row.label}`}
                      onPress={() => confirmClear(row.origin)}
                      style={styles.close}
                    >
                      <Text style={{ color: palette.accent }}>{copy("removeServer")}</Text>
                    </Pressable>
                  )}
                </View>
              );
            })}
            {rows
              ? button("addServer", () => dispatch({ type: "edit", input: "" }))
              : !state.error && <ActivityIndicator color={palette.accent} />}
            {__DEV__ && !config.release && button("clearAllWebsiteData", () => confirmClear(null))}
          </>
        )}
        {state.step === "edit" && (
          <>
            <Text style={[styles.body, { color: palette.body }]}>{copy("serverHint")}</Text>
            <TextInput
              testID="server-address"
              accessibilityLabel={copy("serverAddress")}
              placeholder={copy("serverAddress")}
              placeholderTextColor={palette.body}
              style={[styles.input, { borderColor: palette.outline, color: palette.title }]}
              keyboardType="url"
              autoCapitalize="none"
              autoCorrect={false}
              maxLength={512}
              value={state.input}
              onChangeText={(input) => dispatch({ type: "edit", input })}
              onSubmitEditing={() => check(state.input)}
            />
            {button("checkServer", () => check(state.input))}
          </>
        )}
        {state.step === "checking" && (
          <Text style={[styles.body, { color: palette.body }]}>{copy("checkingServer")}</Text>
        )}
        {(state.step === "checking" || state.step === "saving") && (
          <ActivityIndicator color={palette.accent} />
        )}
        {state.step === "endTrip" && (
          <>
            <Text selectable style={[styles.host, { color: palette.title }]}>
              {state.origin}
            </Text>
            <Text style={[styles.body, { color: palette.body }]}>{copy("endTripDisclosure")}</Text>
            {button("endAndSwitch", () => void choose(state.origin, state.sessionId))}
          </>
        )}
        {state.step === "confirm" && (
          <>
            <Text selectable style={[styles.host, { color: palette.title }]}>
              {state.origin}
            </Text>
            <Text style={[styles.body, { color: palette.body }]}>{copy("serverDisclosure")}</Text>
            {button("useServer", () => void choose(state.origin))}
          </>
        )}
      </ScrollView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    gap: 12,
    minHeight: 44,
  },
  content: { paddingHorizontal: 24, paddingBottom: 48 },
  title: { fontWeight: "600", fontSize: 26, marginBottom: 20 },
  host: { fontWeight: "600", fontSize: 19, marginBottom: 16 },
  choice: { flex: 1, gap: 4, minHeight: 48, justifyContent: "center" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowLabel: { gap: 4 },
  close: { alignSelf: "flex-end", minHeight: 48, justifyContent: "center" },
  button: {
    minHeight: 48,
    marginTop: 24,
    padding: 12,
    borderRadius: BUTTON_SHAPE.borderRadius,
    alignItems: "center",
    justifyContent: "center",
  },
  body: { fontSize: 16, lineHeight: 24, marginBottom: 16 },
  input: { borderWidth: 1, borderRadius: BUTTON_SHAPE.borderRadius, padding: 14, fontSize: 17 },
});
