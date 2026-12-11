import { type ReactNode, useState } from "react";
import {
  RefreshControl,
  ScrollView,
  Text,
  type TextStyle,
  useColorScheme,
  View,
  type ViewStyle,
} from "react-native";

/** 宣纸描金（浅色）与玄墨鎏金（深色）移动端统一色彩令牌。 */
export const lightPalette = {
  bg: "#fbf9f4",
  card: "#ffffff",
  surface: "#f3efe7",
  fg: "#161519",
  fg2: "#3d3a36",
  muted: "#74706a",
  border: "rgba(22, 21, 25, 0.1)",
  borderStrong: "rgba(22, 21, 25, 0.18)",
  gold: "#a67218",
  goldSoft: "rgba(166, 114, 24, 0.12)",
  goldLine: "rgba(166, 114, 24, 0.3)",
  accent: "#d63329",
  link: "#2563eb",
  error: "#dc2626",
  errorSoft: "rgba(220, 38, 38, 0.09)",
  success: "#15803d",
  warning: "#b45309",
};

export const darkPalette = {
  bg: "#0e0d11",
  card: "#17161c",
  surface: "#1f1e26",
  fg: "#f5f2eb",
  fg2: "#d3cec4",
  muted: "#9c968b",
  border: "rgba(255, 255, 255, 0.09)",
  borderStrong: "rgba(255, 255, 255, 0.16)",
  gold: "#e2b456",
  goldSoft: "rgba(226, 180, 86, 0.14)",
  goldLine: "rgba(226, 180, 86, 0.32)",
  accent: "#f0473d",
  link: "#4d8df7",
  error: "#f87171",
  errorSoft: "rgba(248, 113, 113, 0.13)",
  success: "#2dd488",
  warning: "#f5a524",
};

export type MobilePalette = typeof lightPalette;

export function usePalette(): MobilePalette {
  return useColorScheme() === "dark" ? darkPalette : lightPalette;
}

export const colors = {
  bg: lightPalette.bg,
  card: lightPalette.card,
  surface: lightPalette.surface,
  fg: lightPalette.fg,
  gold: lightPalette.gold,
  accent: lightPalette.accent,
  link: lightPalette.link,
  error: lightPalette.error,
  muted: lightPalette.muted,
  border: lightPalette.border,
  success: lightPalette.success,
  warning: lightPalette.warning,
};

export const card: ViewStyle = {
  gap: 10,
  borderWidth: 1,
  borderColor: lightPalette.border,
  backgroundColor: lightPalette.card,
  borderRadius: 14,
  padding: 15,
};

export const heading: TextStyle = {
  fontSize: 22,
  fontWeight: "700",
  letterSpacing: -0.4,
  color: lightPalette.fg,
};

export const subheading: TextStyle = {
  fontSize: 16.5,
  fontWeight: "700",
  letterSpacing: -0.2,
  color: lightPalette.fg,
};

export const muted: TextStyle = {
  color: lightPalette.muted,
  fontSize: 13.5,
  lineHeight: 20,
};

export const input: TextStyle = {
  borderWidth: 1,
  borderColor: lightPalette.borderStrong,
  backgroundColor: lightPalette.surface,
  color: lightPalette.fg,
  borderRadius: 10,
  paddingHorizontal: 12,
  paddingVertical: 11,
  fontSize: 14.5,
};

/** A pull-to-refresh page. */
export function Screen({
  children,
  refreshing,
  onRefresh,
}: {
  children: ReactNode;
  refreshing?: boolean;
  onRefresh?: () => void;
}) {
  const palette = usePalette();
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: palette.bg }}
      contentContainerStyle={{ padding: 18, gap: 16 }}
      refreshControl={
        onRefresh ? (
          <RefreshControl
            tintColor={palette.gold}
            refreshing={Boolean(refreshing)}
            onRefresh={onRefresh}
          />
        ) : undefined
      }
    >
      {children}
    </ScrollView>
  );
}

export function Problem({ message }: { message?: string }) {
  const palette = usePalette();
  if (!message) return null;
  return (
    <View
      style={{
        borderRadius: 12,
        borderWidth: 1,
        borderLeftWidth: 3,
        borderColor: palette.error,
        backgroundColor: palette.errorSoft,
        paddingHorizontal: 12,
        paddingVertical: 10,
      }}
    >
      <Text
        accessibilityRole="alert"
        style={{ color: palette.error, fontSize: 13.5, lineHeight: 20 }}
      >
        {message}
      </Text>
    </View>
  );
}

export function Section({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  const palette = usePalette();
  return (
    <View style={{ gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
        <View
          style={{
            width: 6,
            height: 6,
            borderRadius: 99,
            backgroundColor: palette.gold,
          }}
        />
        <Text
          accessibilityRole="header"
          style={[subheading, { color: palette.fg }]}
        >
          {title}
        </Text>
      </View>
      {children}
    </View>
  );
}

/**
 * One write at a time, with its failure said out loud. `busy` names the action in flight so a
 * screen can disable every control while it runs.
 */
export function useAction() {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  async function run(name: string, work: () => Promise<unknown>) {
    setBusy(name);
    setError("");
    try {
      await work();
      return true;
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Could not complete this action.",
      );
      return false;
    } finally {
      setBusy("");
    }
  }
  return { busy, error, run, setError };
}
