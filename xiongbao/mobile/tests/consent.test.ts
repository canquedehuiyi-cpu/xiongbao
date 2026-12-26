import { expect, test } from "bun:test";
import {
  CONSENT_DUE,
  consentDue,
  consentGate,
  isConsentRefusal,
} from "../src/consent";

test("only a server that says so has something to agree to", () => {
  expect(consentDue({ legalConsentDue: true })).toBe(true);
  // Nothing published, or already agreed.
  expect(consentDue({ legalConsentDue: false })).toBe(false);
  // A server from before the terms.
  expect(consentDue({})).toBe(false);
});
test("nobody signed in is not asked", () => {
  expect(consentGate(undefined, undefined)).toBe("open");
  expect(consentGate(undefined, { userId: "a", due: true })).toBe("open");
});
test("somebody signed in waits for the answer about themselves", () => {
  expect(consentGate("a", undefined)).toBe("checking");
  expect(consentGate("a", { userId: "b", due: false })).toBe("checking");
  expect(consentGate("a", { userId: "b", due: true })).toBe("checking");
});
test("the answer decides", () => {
  expect(consentGate("a", { userId: "a", due: true })).toBe("ask");
  expect(consentGate("a", { userId: "a", due: false })).toBe("open");
});
test("a refusal is recognised by its code and nothing else", () => {
  expect(CONSENT_DUE).toBe("legal_consent_required");
  expect(
    isConsentRefusal({ error: "请先同意", code: "legal_consent_required" }),
  ).toBe(true);
  for (const body of [
    undefined,
    null,
    "legal_consent_required",
    [],
    {},
    { error: "legal_consent_required" },
    { code: "quota_exceeded" },
    { code: 403 },
  ])
    expect(isConsentRefusal(body)).toBe(false);
});
