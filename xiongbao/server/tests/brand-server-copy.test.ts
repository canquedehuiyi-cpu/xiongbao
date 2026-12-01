import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { OLD_PRODUCT } from "../../scripts/brand/guard/words";
import { testAgentConnection } from "../src/agents/connection-test";
import { desktopAuthPage } from "../src/auth/native-browser";
import {
  createOrganizationAuth,
  organizationAuthority,
} from "../src/auth/organization";
import { brandSlug, resetBrand, setBrand } from "../src/brand";
import { accessibilityTitle, identityGuidance } from "../src/copilot";
import {
  linkInstructions,
  turnFailureMessage,
} from "../src/delivery/opentag-agent";
import { defaultPushTitle } from "../src/delivery/router";
import { createTwilioTransport } from "../src/delivery/twilio";
import { PROVIDERS } from "../src/identity/providers";
import { brokerReturnUrl } from "../src/plugins/broker";
import {
  connectorApprovalGuidance,
  grantedToolGuidance,
} from "../src/plugins/tools";
import { type SetupFacts, setupRows } from "../src/setup/checklist";
import { createVoiceProvider } from "../src/voice/provider";

// A deliberately non-default brand: copy that still says a protected word or the default name would show
// up here as a leak instead of passing by coincidence.
beforeEach(() => setBrand({ productName: "甲", englishName: "Jia" }));
afterEach(() => resetBrand());

describe("server copy a customer can read takes its name from the brand", () => {
  test("desktop sign-in page names the product in title, heading and status line", async () => {
    const params = new URLSearchParams({
      provider: "google",
      state: "fixture-state-long",
      code_challenge: "a".repeat(43),
      redirect_uri: "http://127.0.0.1:43123/organization-auth/callback",
    });
    const html = await desktopAuthPage(
      new Request(`https://customer.example/api/auth/desktop?${params}`),
      ["google"],
    ).text();
    expect(html).toContain("<title>Sign in to Jia</title>");
    expect(html).toContain("<h1>Sign in to Jia</h1>");
    expect(html).toContain("to return to Jia.");
    expect(html).not.toContain(OLD_PRODUCT);
  });

  test("a brand name with markup cannot break out of the sign-in page", async () => {
    setBrand({ productName: "甲", englishName: "<b>&" });
    const params = new URLSearchParams({
      provider: "google",
      state: "fixture-state-long",
      code_challenge: "a".repeat(43),
      redirect_uri: "http://127.0.0.1:43123/organization-auth/callback",
    });
    const html = await desktopAuthPage(
      new Request(`https://customer.example/api/auth/desktop?${params}`),
      ["google"],
    ).text();
    expect(html).toContain("<h1>Sign in to &#60;b&#62;&#38;</h1>");
  });

  test("organization sign-in origin refusal", () => {
    expect(() => organizationAuthority("http://customer.example/")).toThrow(
      "Organization sign-in requires an HTTPS Jia origin (HTTP is allowed only on loopback).",
    );
  });

  test("push title, turn failure text, identity sentence and accessibility title", () => {
    expect(defaultPushTitle()).toBe("甲");
    expect(turnFailureMessage()).toBe(
      "Jia could not complete this turn. Try again, or open the conversation in Jia.",
    );
    expect(identityGuidance("Helper")).toStartWith(
      "You are Helper, a Bot in Jia.",
    );
    expect(identityGuidance("Helper")).not.toContain(OLD_PRODUCT);
    expect(accessibilityTitle()).toBe("甲");
  });

  test("organization sign-in: unreadable authority answer and unknown route", async () => {
    const authority = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ user: null }),
    });
    try {
      const auth = createOrganizationAuth({
        authorityUrl: authority.url.origin,
        materializeUser: async (user) => user,
      });
      const value = Buffer.from(
        JSON.stringify({
          authority: authority.url.origin,
          cookie: "better-auth.session_token=abc",
        }),
      ).toString("base64url");
      await expect(
        auth.verifySessionQuietly(`xiongbao.organization-session=${value}`),
      ).rejects.toThrow(
        "The organization gave an answer Jia could not read. Try again.",
      );
      const response = await auth.handler(
        new Request("https://customer.example/api/auth/no-such-route"),
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        error: "Use the Jia organization sign-in screen.",
      });
    } finally {
      authority.stop(true);
    }
  });

  test("connected-app approval guidance sent to the model", () => {
    const text = connectorApprovalGuidance();
    expect(text).toContain("Jia itself asks the person");
    expect(text).toContain("they are asked once, by Jia.");
    expect(text).not.toContain(OLD_PRODUCT);
    expect(
      grantedToolGuidance([{ name: "mcp__demo__send" }] as never),
    ).toContain(connectorApprovalGuidance());
  });

  test("SMS truncation footer", async () => {
    const bodies: string[] = [];
    const twilio = createTwilioTransport({
      accountSid: "AC1",
      authToken: "secret",
      verifyServiceSid: "VA1",
      from: "+15550000000",
      webhookUrl: "https://o.test/sms",
      fetch: async (_url, init) => {
        bodies.push(String(init?.body));
        return Response.json({ sid: "SM1", status: "queued" });
      },
    });
    await twilio.send({
      address: "+15551234567",
      text: "x".repeat(1600),
      id: "out1",
    });
    const body = new URLSearchParams(bodies[0]).get("Body") ?? "";
    expect(body.endsWith("\nOpen Jia to read the full message.")).toBe(true);
  });

  test("voice session instructions", async () => {
    let instructions = "";
    const provider = createVoiceProvider(
      {
        provider: "openai-realtime",
        model: "voice-model",
        apiKey: "voice-secret",
        voice: "marin",
      },
      async (_url, init) => {
        const form = init.body as FormData;
        instructions = JSON.parse(String(form.get("session"))).instructions;
        return new Response("v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n", {
          headers: { "content-type": "application/sdp" },
        });
      },
    );
    await provider.connect({
      sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
      agentName: "Helper",
      userId: "user-1",
      signal: new AbortController().signal,
    });
    expect(instructions).toContain(
      "speaking directly with the user in your Jia channel.",
    );
    expect(instructions).not.toContain(OLD_PRODUCT);
  });

  test("connection-test probe message", async () => {
    let sent = "";
    await testAgentConnection("http://127.0.0.1:9/", {
      allowPrivateHosts: true,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        sent = String(init?.body);
        return new Response("", { status: 500 });
      }) as unknown as typeof fetch,
    });
    expect(JSON.parse(sent).messages[0].content).toBe(
      "This is an automated connection test from Jia. Reply with one short word.",
    );
  });

  test("broker return-address hint uses a neutral example host", () => {
    let message = "";
    try {
      brokerReturnUrl("xiongbao-app");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("https://example.com rather than example.com");
    expect(message).not.toContain("xiongbao.example.com");
  });

  test("setup checklist guide links go to the deployment's support page, or are left out", () => {
    const unset: SetupFacts = {
      model: {
        provider: "openai",
        source: null,
        verdict: "not_checked",
        model: "gpt-5.6-terra",
      },
      computer: false,
      apps: { configured: false, provider: "arcade" },
      chat: false,
    };
    const envFixes = () =>
      setupRows(unset, { productName: "甲", audience: "admin" }).flatMap(
        (row) => (row.fix?.kind === "env" ? [row.fix] : []),
      );

    setBrand({
      productName: "甲",
      englishName: "Jia",
      supportUrl: "https://support.jia.example",
    });
    expect(envFixes().map((fix) => fix.docsUrl)).toEqual([
      "https://support.jia.example",
      "https://support.jia.example",
      "https://support.jia.example",
      "https://support.jia.example",
    ]);

    resetBrand();
    const bare = envFixes();
    expect(bare.map((fix) => fix.names[0])).toEqual([
      "OPENAI_API_KEY",
      "AGENT_COMPUTER_URL",
      "ARCADE_API_KEY",
      "OPENTAG_SHARED_SECRET",
    ]);
    // What the browser receives: no link at all, rather than one to another repository.
    const sent: Record<string, unknown>[] = JSON.parse(JSON.stringify(bare));
    expect(sent.map((fix) => "docsUrl" in fix)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(JSON.stringify(bare)).not.toContain("github.com");
  });

  test("chat-side link sentences call the product by the brand's short name", () => {
    // 甲 gives no short name, so its full name stands in; the default's 熊宝 must not appear.
    expect(linkInstructions("slack")).toContain("我还不知道你在甲里是谁");
    expect(linkInstructions("slack")).toContain("请在甲的「触达方式」里");
    expect(PROVIDERS.slack.instruction?.("abc")).toBe(
      "在 Slack 里私信甲应用，发送这条消息：link abc",
    );
    setBrand({ productName: "甲乙数字员工", shortName: "甲乙" });
    expect(linkInstructions("teams")).toContain("我还不知道你在甲乙里是谁");
    expect(linkInstructions("teams")).not.toContain("熊宝");
  });

  test("technical ids take the brand's slug", () => {
    expect(brandSlug()).toBe("jia");
  });
});
