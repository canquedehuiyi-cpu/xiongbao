import { describe, expect, test } from "bun:test";
import {
  providerName,
  signInWith,
  signInWithEmail,
  signInWithEmailDomain,
  signUpWithEmail,
} from "@/lib/auth/client";

/*
 * A browser origin, which the sign-in call needs for its callback URL and this environment has no
 * window to supply. Stubbed rather than designed around: where the browser sends somebody back to
 * is the browser's own business, and threading it through as an argument would only move the same
 * value to the caller.
 */
(globalThis as { window?: unknown }).window = {
  location: { origin: "http://localhost:3010" },
};

/**
 * Starting sign-in, for each provider a deployment can configure.
 *
 * The point of these is that all three go the same way. Okta is served by the generic OAuth plugin
 * rather than as a named provider, and it would have been easy to give it its own call; it does not
 * have one because the browser should not know which kind of provider it is asking for, so that a
 * deployment can gain one without the app being rebuilt.
 */
describe("signInWith", () => {
  test.each(["google", "microsoft", "okta", "github"] as const)(
    "starts %s through the same call",
    async (provider) => {
      const asked: string[] = [];

      await signInWith(provider, async (input) => {
        asked.push(input.provider);
        return {};
      });

      expect(asked).toEqual([provider]);
    },
  );

  test("sends the browser back where it started", async () => {
    let callbackURL = "";

    await signInWith("google", async (input) => {
      callbackURL = input.callbackURL;
      return {};
    });

    expect(callbackURL).toBe("http://localhost:3010");
  });

  /**
   * A callbackURL that was asked for is the one that gets used.
   *
   * THE DEFAULT ABOVE IS NOT THE PROPERTY. Pinning only the no-argument case leaves the whole
   * resume mechanism untested: a body that builds `window.location.origin` for itself and never
   * reads its third parameter passes "sends the browser back where it started" exactly as this
   * one does, and the brokered flow somebody was signing back in to resume ends at the home
   * screen with the verifier never asked for. The URL asserted here is the shape
   * `resumeUrlFor` produces, since that is the only caller that passes one.
   */
  test("carries the callbackURL it was given, not the origin", async () => {
    const resume = "http://localhost:3010/api/plugins/arcade/verify?flow_id=h1";
    let asked = "";

    await signInWith(
      "google",
      async (input) => {
        asked = input.callbackURL;
        return {};
      },
      resume,
    );

    expect(asked).toBe(resume);
  });

  /** A sign-in the server refuses has to come back to a screen that says why, in words. */
  test("sends a refusal back to the sign-in screen", async () => {
    let asked = "";

    await signInWith(
      "google",
      async (input) => {
        asked = input.errorCallbackURL;
        return {};
      },
      "http://localhost:3010/settings?x=1",
    );

    expect(asked).toBe("http://localhost:3010/sign");

    await signInWith(
      "google",
      async (input) => {
        asked = input.errorCallbackURL;
        return {};
      },
      "http://localhost:3010/tasks/1",
      "http://localhost:3010/sign?redirect=%2Ftasks%2F1",
    );
    expect(asked).toBe("http://localhost:3010/sign?redirect=%2Ftasks%2F1");
  });

  test("throws what the client said when it refuses", async () => {
    const refuse = async () => ({
      error: { message: "That provider is not configured." },
    });

    expect(signInWith("okta", refuse)).rejects.toThrow(
      "That provider is not configured.",
    );
  });

  /**
   * A refusal with nothing to say still has to name the provider.
   *
   * With one button this did not matter. With three, "Could not start sign-in" leaves somebody
   * looking at three buttons with no idea which one failed.
   */
  test("names the provider when the client says nothing", async () => {
    const refuse = async () => ({ error: {} });

    expect(signInWith("microsoft", refuse)).rejects.toThrow("Microsoft");
  });

  test("resolves quietly when the redirect is under way", async () => {
    expect(
      signInWith("google", async () => ({ error: null })),
    ).resolves.toBeUndefined();
  });
});

/**
 * Starting sign-in through whichever identity provider covers an address.
 *
 * The SSO leg had no test of its own, and the screen test that drives it replaces this module, so
 * everything below was unpinned: the address could have been dropped, the callbackURL discarded,
 * the refusal swallowed. It is the same call as `signInWith` with a different first argument, and
 * it carries the resume URL for the same reason — somebody whose session lapsed mid-authorization
 * signs back in through their company's IdP and has to land on the verifier, not on the home
 * screen.
 */
describe("signInWithEmailDomain", () => {
  test("hands the address to the starter", async () => {
    let asked = "";

    await signInWithEmailDomain("someone@company.com", async (input) => {
      asked = input.email;
      return {};
    });

    expect(asked).toBe("someone@company.com");
  });

  test("sends the browser back where it started", async () => {
    let callbackURL = "";

    await signInWithEmailDomain("someone@company.com", async (input) => {
      callbackURL = input.callbackURL;
      return {};
    });

    expect(callbackURL).toBe("http://localhost:3010");
  });

  /** The resume half, for the reason given over the same test for `signInWith`. */
  test("carries the callbackURL it was given, not the origin", async () => {
    const resume = "http://localhost:3010/api/plugins/arcade/verify?flow_id=h1";
    let asked = "";

    await signInWithEmailDomain(
      "someone@company.com",
      async (input) => {
        asked = input.callbackURL;
        return {};
      },
      resume,
    );

    expect(asked).toBe(resume);
  });

  /** Whoever the company sends and we turn away has to land where it is said why, never on the home page. */
  test("names the sign-in screen for a refusal, or the page it was given", async () => {
    const named: string[] = [];
    const start = async (input: { errorCallbackURL: string }) => {
      named.push(input.errorCallbackURL);
      return {};
    };
    const resume = "http://localhost:3010/tasks/1";
    const refusedTo = "http://localhost:3010/sign?redirect=%2Ftasks%2F1";

    await signInWithEmailDomain("someone@company.com", start);
    await signInWithEmailDomain("someone@company.com", start, resume);
    await signInWithEmailDomain(
      "someone@company.com",
      start,
      resume,
      refusedTo,
    );

    expect(named).toEqual([
      "http://localhost:3010/sign",
      "http://localhost:3010/sign",
      refusedTo,
    ]);
  });

  test("throws what the client said when it refuses", async () => {
    const refuse = async () => ({
      error: { message: "That domain is registered to another tenant." },
    });

    expect(
      signInWithEmailDomain("someone@company.com", refuse),
    ).rejects.toThrow("That domain is registered to another tenant.");
  });

  test("says no provider is registered when the client says nothing", async () => {
    const refuse = async () => ({ error: {} });

    expect(
      signInWithEmailDomain("someone@company.com", refuse),
    ).rejects.toThrow("这个邮箱地址没有登记任何身份提供方。");
  });

  test("resolves quietly when the redirect is under way", async () => {
    expect(
      signInWithEmailDomain("someone@company.com", async () => ({
        error: null,
      })),
    ).resolves.toBeUndefined();
  });
});

/**
 * Whoever is turned away at the password form reads why in Chinese, also where the refusal was written in
 * English: by Better Auth, or by our own server, which sends a code with it. Every answer here is one the
 * server gives today.
 */
describe("a password that is refused", () => {
  type Refusal = { code?: string; message?: string; status?: number };
  const refused = (way: "in" | "up", error: Refusal) =>
    (way === "in"
      ? signInWithEmail("someone@company.com", "password", async () => ({
          error,
        }))
      : signUpWithEmail(
          { name: "新人", email: "someone@company.com", password: "password" },
          async () => ({ error }),
        )
    ).then(
      () => "let in",
      (caught: Error) => caught.message,
    );

  test.each([
    [
      {
        code: "INVALID_EMAIL_OR_PASSWORD",
        message: "Invalid email or password",
      },
      "邮箱或密码不对。",
    ],
    [
      {
        code: "access_removed",
        message: "Your access to XiongBao Work has been removed.",
      },
      "这个账号已停用，请联系管理员。",
    ],
    [
      {
        code: "email_domain_refused",
        message: "This deployment doesn't accept that email domain.",
      },
      "这里不接受这个邮箱。请用公司的邮箱登录，或联系管理员。",
    ],
    [
      {
        status: 429,
        message: "Too many requests. Please try again later.",
      },
      "试得太频繁了，请过一会儿再试。",
    ],
    [
      { message: "Internal Server Error" },
      "没能登录。请再试一次，还是不行就联系管理员。",
    ],
    [{}, "没能登录。请再试一次，还是不行就联系管理员。"],
  ] as [Refusal, string][])("signing in, %j", async (error, said) => {
    expect(await refused("in", error)).toBe(said);
  });

  test.each([
    [
      {
        code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
        message: "User already exists. Use another email.",
      },
      "这个邮箱已经有账号了，请直接登录。",
    ],
    [
      { message: "Failed to create user" },
      "没能创建账号。请再试一次，还是不行就联系管理员。",
    ],
  ] as [Refusal, string][])("registering, %j", async (error, said) => {
    expect(await refused("up", error)).toBe(said);
  });

  test("what the server wrote in Chinese is said as it is, whatever its code", async () => {
    const message = "这张邀请已经用过了。请联系管理员重新邀请。";
    for (const way of ["in", "up"] as const)
      expect(await refused(way, { code: "signup_closed", message })).toBe(
        message,
      );
  });
});

describe("providerName", () => {
  test("gives each provider the name people call it", () => {
    expect(providerName("google")).toBe("Google");
    expect(providerName("microsoft")).toBe("Microsoft");
    expect(providerName("okta")).toBe("Okta");
    expect(providerName("github")).toBe("GitHub");
  });
});
