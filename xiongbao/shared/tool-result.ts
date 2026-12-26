/**
 * 工具答的原话。员工自带的运行时把结果再包成一段 JSON 文字才发出来（CopilotKit 的 `TOOL_CALL_RESULT`），服务器上接的
 * 工具照原样发；按开头几个字、按里面的字段认结果的，先剥掉外面这一层。
 */
export function resultText(result: string): string {
  if (!result.startsWith('"')) return result;
  try {
    const text: unknown = JSON.parse(result);
    return typeof text === "string" ? text : result;
  } catch {
    return result;
  }
}
