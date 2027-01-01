import { expect, test } from "bun:test";
import {
  DECLINED_BY_PERSON,
  HANDLED_BY_PERSON,
  MAY_HAVE_BEEN_DONE_SINCE,
  notCarriedOut,
  notDoneOnRecheck,
  OUTCOME_UNKNOWN,
  WITHDRAWN_APPROVALS_OFF,
  WITHDRAWN_RULE_ALLOWS,
} from "@xiongbao/shared/approval-outcomes";
import { VOIDED_REASON, VOIDED_STEP } from "@xiongbao/shared/voided-work";
import { answerOf, answersInGroup } from "../src/approvals/answer";
import type { ApprovalRecord } from "../src/approvals/types";
import { PRIVATE_SHARE_EFFECT } from "../src/proactive/private-share";

const BEGUN = new Date("2026-12-27T08:00:00Z");
/** 批准过、做过了、了结了的一步；每条测试只写不一样的地方。 */
const answer = (how: Partial<ApprovalRecord>, effect = "write") =>
  answerOf({
    status: "completed",
    decision: "allow_once",
    consumedAt: BEGUN,
    result: null,
    ...how,
    effect,
  });
const failed = (content: string, consumedAt: Date | null = BEGUN) => ({
  consumedAt,
  result: { content, error: content },
});

test("a step that was carried out is answered with exactly what it came back with", () => {
  for (const content of [
    "Sent to a@example.com.",
    JSON.stringify({ ok: true, queued: true, key: "k" }),
    // 应用没按时答：做没做成不知道，不能说成「没有成功」。
    JSON.stringify({ ok: false, error: "没有返回", outcomeUnknown: true }),
  ])
    expect(answer({ result: { content } })).toBe(content);
  const failure = JSON.stringify({ ok: false, error: "disk full" });
  expect(answer({ result: { content: failure, error: "disk full" } })).toBe(
    failure,
  );
  const refused = "The vendor reported an error: 收件人不存在";
  expect(answer(failed(refused))).toBe(refused);
});

test("nothing is said of a step the server has not finished with", () => {
  for (const status of ["pending", "approved", "consumed"] as const)
    for (const result of [null, { content: "disk full", error: "disk full" }])
      expect(answer({ status, result })).toBeNull();
});

test("a step that was carried out is known to be, also where the turn that should say so never began", () => {
  const done = { status: "consumed", result: { content: "Sent." } } as const;
  expect(answer(done)).toBe("Sent.");
  // 允许分享以后，存的是叫员工再发一次；那一轮还会去发。
  expect(answer(done, PRIVATE_SHARE_EFFECT)).toBeNull();
});

test("a step the person declined or did themselves is settled the moment they say so", () => {
  const before = { result: null, consumedAt: null };
  expect(answer({ ...before, status: "denied", decision: "deny" })).toBe(
    DECLINED_BY_PERSON,
  );
  expect(answer({ ...before, status: "approved", decision: "handled" })).toBe(
    HANDLED_BY_PERSON,
  );
  // 接着说的时候员工已经用不了了：拒绝还是拒绝，不是「出了错」。
  expect(
    answer({ decision: "deny", ...failed("Use Bots is off.", null) }),
  ).toBe(DECLINED_BY_PERSON);
});

test.each([WITHDRAWN_APPROVALS_OFF, WITHDRAWN_RULE_ALLOWS])(
  "a withdrawn request is nobody's no, and never has the step done twice: %s",
  (content) => {
    const withdrawn = { decision: null, ...failed(content, null) };
    // 服务器正照这句话接着做。
    expect(answer({ status: "denied", ...withdrawn })).toBeNull();
    expect(answer(withdrawn)).toBe(MAY_HAVE_BEEN_DONE_SINCE);
  },
);

test("a share the person allowed is not sent a second time from its old answer", () => {
  const content =
    "The person allowed this share. Send it again now, unchanged.";
  expect(answer({ result: { content } }, PRIVATE_SHARE_EFFECT)).toBe(
    MAY_HAVE_BEEN_DONE_SINCE,
  );
  expect(
    answer(failed("The share is no longer allowed."), PRIVATE_SHARE_EFFECT),
  ).toBe("The share is no longer allowed.");
});

test("a step turned away before it began says so, also where only the reason was kept", () => {
  expect(answer(failed("Use Bots is off.", null))).toBe(
    notDoneOnRecheck("Use Bots is off."),
  );
  for (const said of [
    notDoneOnRecheck("The rule that allowed this was removed before it ran."),
    notCarriedOut("out of tries"),
  ])
    expect(answer(failed(said, null))).toBe(said);
});

test("a step that ended with nothing kept may have been done", () => {
  expect(answer({})).toBe(OUTCOME_UNKNOWN);
  expect(answer(failed(OUTCOME_UNKNOWN))).toBe(OUTCOME_UNKNOWN);
});

test("in a group nobody reads from an employee whose account was disabled", () => {
  const said = [
    VOIDED_REASON,
    VOIDED_STEP,
    "这个账号的访问权限已被收回，这一步没有执行。",
  ].map((reason) => answer(failed(reason, null)) ?? "");
  const told = answersInGroup(
    new Map<string, string | null>([
      ...said.map((text, n) => [`step-${n}`, text] as const),
      ["sent", "Sent: 熊宝账号停用或注销了，请联系管理员恢复。"],
      ["open", null],
    ]),
  );
  for (const [n, text] of said.entries()) {
    expect(text).toMatch(/账号停用过|账号的访问权限/);
    expect(told.get(`step-${n}`)).toStartWith("Not done: ");
    expect(told.get(`step-${n}`)).not.toContain("账号");
  }
  // What a step gave back is somebody's own words, left as they are.
  expect(told.get("sent")).toBe(
    "Sent: 熊宝账号停用或注销了，请联系管理员恢复。",
  );
  expect(told.get("open")).toBeNull();
});
