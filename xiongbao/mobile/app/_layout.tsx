import * as Notifications from "expo-notifications";
import { router, Stack } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { useEffect, useRef } from "react";
import { View } from "react-native";
import { authClient, serverUrl } from "../src/auth";
import { ConsentCover, useConsent } from "../src/legal-consent";
import { notificationDestination } from "../src/links";
import { usePalette } from "../src/ui";

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});
export default function Layout() {
  const palette = usePalette();
  const { data: session } = authClient.useSession();
  const consent = useConsent(session?.user.id);
  const covered = consent.gate !== "open";
  // A tapped notification waits until the person may use the app.
  const ready = Boolean(session) && !covered;
  const pending = useRef<unknown>(null);
  const handled = useRef<string | null>(null);
  useEffect(() => {
    const open = (response: Notifications.NotificationResponse) => {
      const id = response.notification.request.identifier;
      if (handled.current === id) return;
      pending.current = response.notification.request.content.data;
      if (ready) {
        const destination = notificationDestination(pending.current);
        if (destination && "webPath" in destination)
          void WebBrowser.openBrowserAsync(
            `${serverUrl}${destination.webPath}`,
          );
        else if (destination) router.push(destination);
        handled.current = id;
        pending.current = null;
      }
    };
    const last = Notifications.getLastNotificationResponse();
    if (last) open(last);
    const subscription =
      Notifications.addNotificationResponseReceivedListener(open);
    return () => subscription.remove();
  }, [ready]);
  return (
    <View style={{ flex: 1 }}>
      <View
        style={{ flex: 1 }}
        accessibilityElementsHidden={covered}
        importantForAccessibility={covered ? "no-hide-descendants" : "auto"}
      >
        <Stack
          screenOptions={{
            headerBackTitle: "Back",
            headerStyle: { backgroundColor: palette.bg },
            headerTintColor: palette.fg,
            headerTitleStyle: { fontWeight: "700", fontSize: 16 },
            headerShadowVisible: false,
            contentStyle: { backgroundColor: palette.bg },
          }}
        >
          <Stack.Screen name="index" options={{ title: "熊宝" }} />
          <Stack.Screen
            name="conversation"
            options={{ title: "Conversation" }}
          />
          <Stack.Screen
            name="approvals"
            options={{ title: "Approval inbox" }}
          />
          <Stack.Screen name="needs-you" options={{ title: "Needs you" }} />
          <Stack.Screen name="bots" options={{ title: "Bots" }} />
          <Stack.Screen name="bot" options={{ title: "Bot" }} />
          <Stack.Screen name="computer" options={{ title: "Computer" }} />
          <Stack.Screen name="routine" options={{ title: "Routine" }} />
          <Stack.Screen name="memory" options={{ title: "Memory" }} />
          <Stack.Screen name="rules" options={{ title: "Custom rules" }} />
          <Stack.Screen name="plugins" options={{ title: "Plugins" }} />
        </Stack>
      </View>
      {covered && <ConsentCover consent={consent} />}
    </View>
  );
}
