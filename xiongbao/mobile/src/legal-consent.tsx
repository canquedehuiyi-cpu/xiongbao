import * as WebBrowser from "expo-web-browser";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  BackHandler,
  Button,
  Keyboard,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { api, type LegalSummary, onConsentRefused, RequestError } from "./api";
import { serverUrl } from "./auth";
import {
  CONSENT_OUTDATED_MESSAGE,
  type ConsentAnswer,
  consentDue,
  consentGate,
} from "./consent";
import { signOut } from "./sign-out";
import { heading, muted, Problem, Screen, useAction, usePalette } from "./ui";
import { useLoad } from "./use-load";

/**
 * Whether the person signed in now still has to agree to the published terms. Asked at sign-in and
 * again when a request is refused for it; while nothing is settled it asks every ten seconds, as every
 * screen here does, and once they may go on it stops.
 */
export function useConsent(userId: string | undefined) {
  const [answer, setAnswer] = useState<ConsentAnswer>();
  const gate = consentGate(userId, answer);
  const load = useCallback(async () => {
    if (!userId) return;
    const { user } = await api<{ user: { legalConsentDue?: boolean } }>(
      "/api/me",
    );
    setAnswer({ userId, due: consentDue(user) });
  }, [userId]);
  const { error, pending, refresh } = useLoad(load, gate !== "open");
  useEffect(() => {
    if (!userId) setAnswer(undefined);
  }, [userId]);
  // Forgetting "agreed" is what asks again. Somebody already being asked keeps the page they are on.
  useEffect(
    () =>
      onConsentRefused(() => setAnswer((now) => (now?.due ? now : undefined))),
    [],
  );
  return { gate, error, pending, refresh };
}

type Consent = ReturnType<typeof useConsent>;

/**
 * Lies over the whole app while `gate` is not `open`. Over it rather than instead of it: a Stack that is
 * taken away forgets which screen was open and the message somebody had typed.
 */
export function ConsentCover({ consent }: { consent: Consent }) {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const action = useAction();
  useEffect(() => {
    Keyboard.dismiss();
    // Android's back button would otherwise go back in the app underneath.
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      BackHandler.exitApp();
      return true;
    });
    return () => back.remove();
  }, []);
  return (
    <View
      style={[
        StyleSheet.absoluteFill,
        {
          backgroundColor: palette.bg,
          paddingTop: insets.top,
          paddingRight: insets.right,
          paddingBottom: insets.bottom,
          paddingLeft: insets.left,
        },
      ]}
    >
      {consent.gate === "ask" ? (
        <AskConsent consent={consent} action={action} />
      ) : (
        <CheckConsent consent={consent} action={action} />
      )}
    </View>
  );
}

type Asking = { consent: Consent; action: ReturnType<typeof useAction> };

function SignOut({ action }: { action: Asking["action"] }) {
  return (
    <Button
      title="退出登录"
      disabled={Boolean(action.busy)}
      onPress={() => {
        void action.run("sign-out", signOut);
      }}
    />
  );
}

/** Before the server has said whether anything is due. */
function CheckConsent({ consent, action }: Asking) {
  const refresh = () => void consent.refresh();
  return (
    <Screen refreshing={consent.pending} onRefresh={refresh}>
      <Text style={muted}>
        {consent.error
          ? "读不到账号信息，暂时不能确认你是否同意过《用户协议》和《隐私政策》。应用会自动重试。"
          : "正在读取账号信息…"}
      </Text>
      <Problem message={action.error || consent.error} />
      {consent.error ? (
        <>
          <Button title="重试" disabled={consent.pending} onPress={refresh} />
          <SignOut action={action} />
        </>
      ) : null}
    </Screen>
  );
}

function AskConsent({ consent, action }: Asking) {
  const palette = usePalette();
  // What the tick was set for, so that newer texts start without it.
  const [ticked, setTicked] = useState<string>();
  const [changed, setChanged] = useState(false);
  const shown = useRef<string>(undefined);
  const { refresh } = consent;
  // Only to say why somebody who agreed before is asked again. Not being able to read it stops nobody.
  const [because, setBecause] = useState<string>();
  const explained = useRef<string>(undefined);
  const explain = useCallback((revision: string) => {
    if (explained.current === revision) return;
    api<{ because?: string | null }>("/api/me/legal-consent").then(
      (history) => {
        explained.current = revision;
        setBecause(history.because ?? undefined);
      },
      () => {},
    );
  }, []);
  const loadLegal = useCallback(async () => {
    const summary = await api<LegalSummary>("/api/legal");
    if (summary.published) {
      if (shown.current && shown.current !== summary.revision) setChanged(true);
      shown.current = summary.revision;
      // The sentence names the version in force, so newer texts need it read again.
      explain(summary.revision);
    }
    // Nothing published any more, so nothing to agree to: the server says so on /api/me too.
    else await refresh();
    return summary;
  }, [refresh, explain]);
  const legal = useLoad(loadLegal);
  const published = legal.data?.published ? legal.data : undefined;
  const revision = published?.revision;
  const agreed = revision !== undefined && ticked === revision;

  const agree = () =>
    action.run("agree", async () => {
      try {
        await api("/api/me/legal-consent", {
          method: "POST",
          body: { version: revision, via: "app" },
        });
      } catch (failure) {
        if (!(failure instanceof RequestError) || failure.status !== 409)
          throw failure;
        await legal.refresh();
        throw new Error(CONSENT_OUTDATED_MESSAGE);
      }
      await refresh();
    });

  return (
    <Screen
      refreshing={legal.pending}
      onRefresh={() => {
        void legal.refresh();
        void refresh();
      }}
    >
      <Text accessibilityRole="header" style={[heading, { color: palette.fg }]}>
        请确认协议和隐私政策
      </Text>
      <Text style={{ color: palette.fg }}>
        继续使用前，请先阅读《用户协议》和《隐私政策》。
      </Text>
      {published ? (
        <Text style={muted}>
          由{published.operator.name}公布，版本 {published.version}，
          {published.effectiveDate} 起生效。
        </Text>
      ) : null}
      {because ? <Text style={{ color: palette.fg }}>{because}</Text> : null}
      <LegalLink title="《用户协议》" path="/legal/terms" />
      <LegalLink title="《隐私政策》" path="/legal/privacy" />
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked: agreed, disabled: !revision }}
        disabled={!revision || Boolean(action.busy)}
        onPress={() => {
          action.setError("");
          setChanged(false);
          setTicked(agreed ? undefined : revision);
        }}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingVertical: 8,
        }}
      >
        <View
          style={{
            width: 22,
            height: 22,
            alignItems: "center",
            justifyContent: "center",
            borderWidth: 1,
            borderRadius: 6,
            borderColor: agreed ? palette.link : palette.muted,
            backgroundColor: agreed ? palette.link : palette.card,
          }}
        >
          {agreed ? (
            <Text style={{ color: "#ffffff", fontWeight: "700" }}>✓</Text>
          ) : null}
        </View>
        <Text style={{ flex: 1, color: palette.fg }}>
          我已阅读并同意《用户协议》和《隐私政策》
        </Text>
      </Pressable>
      <Problem
        message={
          action.error ||
          (changed ? CONSENT_OUTDATED_MESSAGE : "") ||
          (legal.error ? `没能读到协议的版本：${legal.error}` : "") ||
          consent.error
        }
      />
      {legal.error ? (
        <Button
          title="重试"
          disabled={legal.pending}
          onPress={() => void legal.refresh()}
        />
      ) : null}
      <Button
        title={action.busy === "agree" ? "请稍候…" : "同意并继续"}
        disabled={!agreed || Boolean(action.busy)}
        onPress={() => void agree()}
      />
      <SignOut action={action} />
    </Screen>
  );
}

/** One of the two texts, on the server's own page, which needs no sign-in. */
function LegalLink({ title, path }: { title: string; path: string }) {
  const palette = usePalette();
  return (
    <Pressable
      accessibilityRole="link"
      hitSlop={6}
      onPress={() => {
        void WebBrowser.openBrowserAsync(`${serverUrl}${path}`);
      }}
    >
      <Text style={{ fontSize: 18, color: palette.link }}>{title}</Text>
    </Pressable>
  );
}
