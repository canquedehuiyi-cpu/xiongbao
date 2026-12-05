import { expect, test } from "bun:test";
import { appErrorInWords, toolsListError } from "@/lib/plugins/tools-error";

/**
 * 应用的 `lastError` 给人看的样子：服务器记下的厂商拒绝（`server/src/plugins/mcp.ts` 的 `vendorFailure`）
 * 是英文，模型和日志读原文；画到页面上按状态码换成中文（xiongbao-copy），其余照原样。
 */

const REJECTED =
  "The vendor rejected this credential (401). For a connector reached as the person asking, reconnecting the account is the usual fix; if it persists, the scopes it was granted may not cover this server.";
const REFUSED =
  "The vendor accepted the credential and refused the request (403). The account may lack access, or the API may not be enabled for this project.";
const REFUSED_SAYING =
  "The vendor accepted the credential and refused the request (403). It said: Drive MCP API has not been used in project 123.";

test("a 401 reads as Chinese, with what to do next", () => {
  expect(appErrorInWords(REJECTED)).toBe(
    "对方不接受你的账号或访问令牌（401）。重新连接账号，或换一个访问令牌，再刷新。",
  );
});

test("a 403 reads as Chinese, keeping the vendor's own words when it gave some", () => {
  const sentence =
    "对方认得你的账号，但拒绝了这次请求（403）。这个账号可能没有权限，或对方那边还没打开这项服务。";
  expect(appErrorInWords(REFUSED)).toBe(sentence);
  expect(appErrorInWords(REFUSED_SAYING)).toBe(
    `${sentence}对方的原话：Drive MCP API has not been used in project 123.`,
  );
});

test("another status reads as Chinese too; anything else is left as it is", () => {
  expect(appErrorInWords("The vendor answered 502.")).toBe(
    "对方回了 502，没能列出工具。稍后再刷新。",
  );
  expect(appErrorInWords("找不到这个应用。")).toBe("找不到这个应用。");
});

test("the tool list's empty state says the same", () => {
  for (const personal of [false, true])
    expect(toolsListError(REJECTED, { title: "Notion", personal })).toBe(
      appErrorInWords(REJECTED),
    );
  expect(toolsListError(null, { title: "Notion", personal: false })).toBeNull();
});
