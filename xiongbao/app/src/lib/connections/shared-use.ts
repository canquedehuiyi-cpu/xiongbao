import { tryClient } from "@/lib/client";
import type { BotSharedApps } from "@/lib/plugins/shared-use";
import { redactDiagnostic } from "@/lib/settings/redact";

/**
 * 一位员工用团队账号的记录（`GET /api/plugins/shared-use/bot/:botId`），读成四种之一（spec §5.5 末）：
 *
 * - `none`：服务器答了，这位员工确实没有用任何团队账号，也没有待处理的申请；
 * - `identity_mismatch`：服务器答 403，只有员工的主人和管理员看得到；
 * - `error`：别的一切，`reason` 是读得懂的原因。包括 404 正文只有 `404 Not Found` 的那种：那是路由根本没挂
 *   （服务器只在接了连接应用的服务时才挂共享使用的路由，见 `server/src/plugins/routes.ts` 末尾的
 *   `mountSharedUseRoutes`），不是「没有记录」；
 * - `ok`：有记录。
 *
 * 这几种不能互相冒充，也不能当成「未授予」。所以这里的失败是值不是异常（`tryClient`）：调用方要按种类说话。
 */
export type SharedUseRead =
  | { kind: "none" }
  | { kind: "identity_mismatch" }
  | { kind: "error"; reason: string }
  | { kind: "ok"; grants: BotSharedApps };

/** 原因里最多留多少字：服务器偶尔会把一整页 HTML 当正文回来。 */
const MAX_REASON = 200;

function isBotSharedApps(value: unknown): value is BotSharedApps {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return Array.isArray(record.apps) && Array.isArray(record.pending);
}

/** 「HTTP 404：404 Not Found（请求 ID：…）」：服务器的原话（JSON 的 `error`，否则正文第一行）和请求 ID。 */
function describeFailure(
  status: number,
  text: string,
  requestId: string | null,
): string {
  let said = text.trim();
  try {
    const body: unknown = JSON.parse(said);
    if (
      body !== null &&
      typeof body === "object" &&
      typeof (body as { error?: unknown }).error === "string"
    )
      said = (body as { error: string }).error;
  } catch {
    // 不是 JSON：就用正文本身。
  }
  // 先脱敏再截短：截断处若落在一串令牌中间，剩下的前半截短到认不出来，就会原样漏出去。
  said = redactDiagnostic(said.split("\n")[0] ?? "").slice(0, MAX_REASON);
  const id = requestId ? `（请求 ID：${requestId}）` : "";
  return `HTTP ${status}${said ? `：${said}` : ""}${id}`;
}

export async function readSharedUse(botId: string): Promise<SharedUseRead> {
  let response: Response;
  try {
    response = await tryClient(
      `/api/plugins/shared-use/bot/${encodeURIComponent(botId)}`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      kind: "error",
      reason: redactDiagnostic(`连不上后端：${message}`).slice(0, MAX_REASON),
    };
  }
  if (response.status === 403) return { kind: "identity_mismatch" };
  const text = await response.text().catch(() => "");
  const requestId = response.headers.get("x-request-id");
  if (!response.ok)
    return {
      kind: "error",
      reason: describeFailure(response.status, text, requestId),
    };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!isBotSharedApps(body))
    return {
      kind: "error",
      reason: describeFailure(response.status, "回答不是预期的格式", requestId),
    };
  if (body.apps.length === 0 && body.pending.length === 0)
    return { kind: "none" };
  return { kind: "ok", grants: body };
}
