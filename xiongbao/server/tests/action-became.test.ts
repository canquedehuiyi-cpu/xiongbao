import { expect, test } from "bun:test";
import { actionBecame } from "../src/approvals/action-became";
import type { ApprovalRecord } from "../src/approvals/types";
import { PRIVATE_SHARE_EFFECT } from "../src/proactive/private-share";

const became = (
  record: Partial<Pick<ApprovalRecord, "status" | "decision" | "result">>,
  action: { toolRef?: string; effect?: string } = {},
) =>
  actionBecame({
    status: "consumed",
    decision: "allow_once",
    result: { content: "Sent." },
    ...record,
    action: { toolRef: "gmail/send_email", effect: "write", ...action },
  } as ApprovalRecord);

test("an action that ran and answered was done, and so was one the person did", () => {
  expect(became({})).toBe("done");
  expect(became({ result: { content: '{"ok":true,"exitCode":0}' } })).toBe(
    "done",
  );
  expect(became({ result: { content: "{ not a step's answer" } })).toBe("done");
  expect(
    became({ status: "approved", decision: "handled", result: null }),
  ).toBe("done");
});

test("one that never started was not done: declined, turned away by the last check, or still approved", () => {
  const refused = { content: "Not done.", error: "Not done." };
  expect(became({ status: "denied", decision: "deny", result: null })).toBe(
    "not_done",
  );
  expect(became({ status: "denied", decision: "deny", result: refused })).toBe(
    "not_done",
  );
  expect(became({ status: "approved", result: refused })).toBe("not_done");
  expect(became({ status: "approved", result: null })).toBe("not_done");
});

test("one that started and nothing vouches for is neither", () => {
  expect(became({ result: null })).toBe("unsure");
  expect(became({ result: { content: "Lost.", error: "Lost." } })).toBe(
    "unsure",
  );
  for (const step of [
    { ok: false, error: "refused" },
    { ok: true, queued: true, key: "k" },
    { ok: true, exitCode: 2 },
    { ok: true, timedOut: true },
  ])
    expect(became({ result: { content: JSON.stringify(step) } })).toBe(
      "unsure",
    );
});

test("allowing a hand-off or a private share does not do what it was for", () => {
  expect(became({}, { toolRef: "bot/message_bot" })).toBe("unsure");
  expect(became({}, { effect: PRIVATE_SHARE_EFFECT })).toBe("not_done");
});
