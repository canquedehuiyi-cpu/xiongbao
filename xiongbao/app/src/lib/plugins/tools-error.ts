import { readConnectPrompt } from "@xiongbao/shared/connect-prompt";

/**
 * What an app's empty tool list says about the last time its tools were asked for.
 *
 * `lastError` is the server's record of why the last refresh listed nothing, and the refresh runs as
 * the person who pressed it. When that person had not connected the app, the record is the refusal
 * a Bot gets, which opens with the `[connect-app]{...}` marker the chat draws as a card. A page has
 * no card to draw there, so the marker never reaches the screen: the team edition shows the
 * refusal's own sentence, and the personal edition points its one person at the Connect above,
 * because "ask again" is about a conversation and this is a page.
 *
 * Any other record is the server's own sentence, shown as it is.
 */
export function toolsListError(
  lastError: string | null,
  reader: { title: string; personal: boolean },
): string | null {
  if (lastError === null) return null;
  const prompt = readConnectPrompt(lastError);
  if (!prompt) return appErrorInWords(lastError);
  if (!reader.personal) return prompt.message || null;
  return prompt.reason === "reconnect"
    ? `你对 ${reader.title} 的授权已被撤回。在上面重新连接后才能列出它的工具。`
    : `在上面连接你的 ${reader.title} 账号后才能列出它的工具。`;
}

/*
 * 服务器写进 `lastError` 的厂商拒绝（`server/src/plugins/mcp.ts` 的 `vendorFailure`）是英文，模型和日志读的
 * 也是它，所以原文不动，画到页面上时按状态码换成中文（xiongbao-copy）。403 时厂商自己的原话照登在后面：
 * 那是对方说明缺什么的地方（例如哪个 API 没打开），换不成我们的话。
 */
const REJECTED_401 = "The vendor rejected this credential (401).";
const REFUSED_403 =
  "The vendor accepted the credential and refused the request (403).";
const ANSWERED = /^The vendor answered (\d{3})\.$/;

/**
 * 一个应用的 `lastError` 给人看的样子：认得出的厂商拒绝换成中文，其余照原样。
 */
export function appErrorInWords(lastError: string): string {
  if (lastError.startsWith(REJECTED_401))
    return "对方不接受你的账号或访问令牌（401）。重新连接账号，或换一个访问令牌，再刷新。";
  if (lastError.startsWith(REFUSED_403)) {
    const said = lastError.match(/It said: ([\s\S]+)$/)?.[1]?.trim();
    const sentence =
      "对方认得你的账号，但拒绝了这次请求（403）。这个账号可能没有权限，或对方那边还没打开这项服务。";
    return said ? `${sentence}对方的原话：${said}` : sentence;
  }
  const answered = lastError.match(ANSWERED)?.[1];
  if (answered) return `对方回了 ${answered}，没能列出工具。稍后再刷新。`;
  return lastError;
}
