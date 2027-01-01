import { expect, test } from "bun:test";
import { acpCardOf } from "@/components/channels/acp-cards";
import { type ApprovalInboxData, approvedSteps } from "@/lib/approvals";

const request = (
  status: string,
  toolCallId: string,
  action: Record<string, unknown> = {},
) => ({
  id: `request-${toolCallId}`,
  status,
  action: { toolRef: "gmail", threadId: "t1", toolCallId, ...action },
});
const inbox = (...requests: unknown[]) =>
  ({ requests }) as unknown as ApprovalInboxData;
const steps = (data: ApprovalInboxData | undefined, threadId = "t1") => {
  const { waiting, over } = approvedSteps(data, threadId);
  return { waiting: [...waiting].sort(), over: [...over].sort() };
};

test("a step waits for the server until its approval has ended, in this conversation only", () => {
  expect(
    steps(
      inbox(
        request("pending", "waiting"),
        request("approved", "allowed"),
        request("consumed", "running"),
        request("denied", "declined"),
        request("completed", "over"),
        request("pending", "elsewhere", { threadId: "t2" }),
        request("pending", ""),
      ),
    ),
  ).toEqual({
    waiting: ["allowed", "declined", "running", "waiting"],
    over: ["over"],
  });
});

test("a step asked about twice waits while either is open", () => {
  expect(
    steps(inbox(request("completed", "twice"), request("pending", "twice"))),
  ).toEqual({ waiting: ["twice"], over: [] });
});

test("an external employee's step goes by the id the conversation uses, and waits only until it is decided", () => {
  // 外部员工的审批决定以后没有「了结」这个状态，再算在等就永远等下去。
  const acp = (status: string, call: string) =>
    request(status, `acp:device:${call}`, {
      toolRef: "acp/execute",
      target: { acp: { toolCallId: call } },
    });
  expect(
    steps(inbox(acp("pending", "a"), acp("approved", "b"), acp("denied", "c"))),
  ).toEqual({ waiting: ["a"], over: [] });
});

test("what counts as an external employee's step is what its card says", () => {
  for (const toolRef of ["acp/execute", "gmail"])
    for (const target of [
      null,
      "text",
      [],
      {},
      { acp: null },
      { acp: "text" },
      { acp: [] },
      { acp: {} },
      { acp: { toolCallId: 7 } },
      { acp: { toolCallId: "" } },
      { acp: { toolCallId: "its-own" } },
    ]) {
      const card = acpCardOf({ toolRef, target });
      const call = card ? card.toolCallId : "the-action";
      expect(
        steps(inbox(request("pending", "the-action", { toolRef, target }))),
      ).toEqual({ waiting: call ? [call] : [], over: [] });
    }
});

test("no inbox, or no conversation, says nothing", () => {
  expect(steps(undefined)).toEqual({ waiting: [], over: [] });
  expect(steps(inbox(request("pending", "c", { threadId: "" })), "")).toEqual({
    waiting: [],
    over: [],
  });
});
