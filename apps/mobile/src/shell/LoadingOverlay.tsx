import type { ReactElement } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import type { MobileLocale } from "../../config/nativeCopy";
import { useNativePalette } from "./nativeTheme";
import { shellCopy } from "./shellCopy";

const styles = StyleSheet.create({
  fill: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  loadingLabel: { marginTop: 16, fontSize: 16 },
});

export function LoadingOverlay({ locale }: { locale: MobileLocale }): ReactElement {
  const palette = useNativePalette();
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={shellCopy(locale, "loading")}
      style={[styles.fill, { backgroundColor: palette.background }]}
      testID="shell-loading"
    >
      <ActivityIndicator size="large" color={palette.accent} />
      <Text style={[styles.loadingLabel, { color: palette.body }]}>
        {shellCopy(locale, "loading")}
      </Text>
    </View>
  );
}
