import { randomUUID } from "node:crypto";
import {
  isDeepSeekModelName,
  withToolTurnReasoning,
} from "../../models/deepseek-thinking";
import type { ModelWire } from "./upstream";
import { chatCompletionsUsage } from "./usage";

/**
 * 路线图 T-13：外部编码员工模型代理的 Chat Completions 双向协议转换层。
 *
 * 当员工绑定的模型不原生提供 OpenAI Responses（Codex）或 Anthropic Messages（Claude Code）端点，
 * 但提供标准 OpenAI Chat Completions（如智谱、Kimi/Moonshot、Qwen/DashScope、OpenRouter、私有 vLLM 等）时，
 * 负责将请求体、非流式响应体、流式 SSE 事件、tool_calls 分片与思考字段（`reasoning_content` / `reasoning`）
 * 双向转换；原生兼容端点（DeepSeek 双协议、OpenAI Responses、Anthropic Messages）继续在 `proxy.ts` 零开销直通。
 */

/** 当调用方传入无法无损映射到 Chat Completions 的请求约束时抛出，由代理转为 HTTP 400。 */
export class UnsupportedTranslationError extends Error {
  override name = "UnsupportedTranslationError";
}

type JsonObject = Record<string, unknown>;

type ChatToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | JsonObject[] | null;
  reasoning_content?: string;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
};

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const MAX_SSE_LINE_CHARS = 4 * 1024 * 1024;

function serializeJson(value: unknown, fallback: string): string {
  if (typeof value === "string") return value;
  if (value === undefined) return fallback;
  try {
    return JSON.stringify(value) ?? fallback;
  } catch {
    return fallback;
  }
}

function parseToolArguments(raw: unknown): JsonObject {
  if (isRecord(raw)) return raw;
  if (typeof raw !== "string") return raw === undefined ? {} : { value: raw };
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : { value: parsed };
  } catch {
    return { _raw: raw };
  }
}

function reasoningFrom(value: JsonObject | undefined): string | undefined {
  if (!value) return undefined;
  const direct = asString(value.reasoning_content) ?? asString(value.reasoning);
  return direct !== undefined && direct.length > 0 ? direct : undefined;
}

function refusalFrom(value: JsonObject | undefined): string | undefined {
  if (!value) return undefined;
  const direct = asString(value.refusal);
  if (direct !== undefined && direct.length > 0) return direct;
  if (!Array.isArray(value.content)) return undefined;
  const joined = value.content
    .map((part) =>
      isRecord(part) && part.type === "refusal"
        ? (asString(part.refusal) ?? "")
        : "",
    )
    .join("");
  return joined.length > 0 ? joined : undefined;
}

function anthropicImageToChatPart(block: JsonObject): JsonObject | null {
  if (!isRecord(block.source)) return null;
  const sourceType = asString(block.source.type);
  if (sourceType === "base64") {
    const mediaType = asString(block.source.media_type) ?? "image/png";
    const data = asString(block.source.data);
    if (!data) return null;
    return {
      type: "image_url",
      image_url: { url: `data:${mediaType};base64,${data}` },
    };
  }
  if (sourceType === "url") {
    const url = asString(block.source.url);
    if (!url) return null;
    return { type: "image_url", image_url: { url } };
  }
  return null;
}

function responsesImageToChatPart(part: JsonObject): JsonObject | null {
  const url =
    asString(part.image_url) ??
    (isRecord(part.image_url) ? asString(part.image_url.url) : undefined);
  if (!url) return null;
  const detail =
    asString(part.detail) ??
    (isRecord(part.image_url) ? asString(part.image_url.detail) : undefined);
  return {
    type: "image_url",
    image_url: { url, ...(detail ? { detail } : {}) },
  };
}

function extractResponsesToolOutput(
  output: unknown,
  callId: string,
): { content: string; imageParts: JsonObject[] } {
  if (!Array.isArray(output)) {
    return { content: serializeJson(output, ""), imageParts: [] };
  }
  const imageParts: JsonObject[] = [];
  const segments: string[] = [];
  for (const part of output) {
    if (typeof part === "string") {
      segments.push(part);
      continue;
    }
    if (!isRecord(part)) continue;
    if (part.type === "input_text" || part.type === "text") {
      segments.push(asString(part.text) ?? "");
    } else if (part.type === "input_image") {
      const imagePart = responsesImageToChatPart(part);
      if (!imagePart) {
        throw new UnsupportedTranslationError(
          "当前模型的 Chat Completions 兼容转换仅支持 function_call_output 中携带 image_url 的 input_image 内容块。",
        );
      }
      imageParts.push(imagePart);
    } else if (part.type === "input_file") {
      throw new UnsupportedTranslationError(
        "当前模型的 Chat Completions 兼容转换不支持 function_call_output 中的 input_file 内容块。",
      );
    } else {
      segments.push(serializeJson(part, ""));
    }
  }
  if (imageParts.length === 0) {
    return { content: serializeJson(output, ""), imageParts: [] };
  }
  segments.push(
    callId
      ? `[${imageParts.length} image(s) attached in the following user message for function_call_output ${callId}]`
      : `[${imageParts.length} image(s) attached in the following user message]`,
  );
  return {
    content: segments.filter((segment) => segment.length > 0).join("\n"),
    imageParts: [
      {
        type: "text",
        text: callId
          ? `Attached image(s) returned by function_call_output (${callId}):`
          : "Attached image(s) returned by function_call_output:",
      },
      ...imageParts,
    ],
  };
}

function translateResponsesTextFormat(text: unknown): JsonObject | undefined {
  if (text === undefined || text === null) return undefined;
  if (!isRecord(text)) {
    throw new UnsupportedTranslationError(
      "请求参数 text 必须是对象，无法转换为 Chat Completions 请求。",
    );
  }
  const format = text.format;
  if (format === undefined || format === null) return undefined;
  if (!isRecord(format)) {
    throw new UnsupportedTranslationError(
      "请求参数 text.format 必须是对象，无法转换为 Chat Completions 的 response_format。",
    );
  }
  const formatType = asString(format.type);
  if (formatType === "text" || formatType === "json_object") {
    return { type: formatType };
  }
  if (formatType === "json_schema") {
    const name = asString(format.name)?.trim();
    const schema = isRecord(format.schema) ? format.schema : undefined;
    if (!name || !schema) {
      throw new UnsupportedTranslationError(
        "请求参数 text.format (json_schema) 必须提供非空 name 与对象类型 schema。",
      );
    }
    return {
      type: "json_schema",
      json_schema: {
        name,
        schema,
        ...(typeof format.description === "string"
          ? { description: format.description }
          : {}),
        ...(typeof format.strict === "boolean"
          ? { strict: format.strict }
          : {}),
      },
    };
  }
  throw new UnsupportedTranslationError(
    `当前模型的 Chat Completions 兼容转换不支持输出格式 text.format.type="${formatType ?? ""}"。`,
  );
}

function translateAnthropicOutputFormat(
  format: unknown,
): JsonObject | undefined {
  if (format === undefined || format === null) return undefined;
  if (!isRecord(format)) {
    throw new UnsupportedTranslationError(
      "请求参数 output_format 必须是对象，无法转换为 Chat Completions 的 response_format。",
    );
  }
  const formatType = asString(format.type);
  if (formatType === "json_schema") {
    const schema = isRecord(format.schema) ? format.schema : undefined;
    if (!schema) {
      throw new UnsupportedTranslationError(
        "请求参数 output_format (json_schema) 必须提供对象类型 schema。",
      );
    }
    const name = asString(format.name)?.trim() || "output";
    return {
      type: "json_schema",
      json_schema: {
        name,
        schema,
        ...(typeof format.strict === "boolean"
          ? { strict: format.strict }
          : { strict: true }),
      },
    };
  }
  throw new UnsupportedTranslationError(
    `当前模型的 Chat Completions 兼容转换不支持输出格式 output_format.type="${formatType ?? ""}"。`,
  );
}

function textFromChatContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (!isRecord(part)) return "";
      if (part.type === "text" || part.type === "output_text") {
        return asString(part.text) ?? "";
      }
      return "";
    })
    .join("");
}

function responsesReasoningText(item: JsonObject): string {
  const parts = Array.isArray(item.summary)
    ? item.summary
    : Array.isArray(item.content)
      ? item.content
      : [];
  return parts
    .map((part) => {
      if (typeof part === "string") return part;
      if (!isRecord(part)) return "";
      return asString(part.text) ?? "";
    })
    .filter((text) => text.length > 0)
    .join("\n");
}

function responsesUserContent(content: unknown): string | JsonObject[] {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: JsonObject[] = [];
  let allText = true;
  for (const part of content) {
    if (typeof part === "string") {
      parts.push({ type: "text", text: part });
      continue;
    }
    if (!isRecord(part)) {
      throw new UnsupportedTranslationError(
        `当前模型的 Chat Completions 兼容转换不支持用户消息内容项（${typeof part}）。`,
      );
    }
    if (part.type === "input_text" || part.type === "text") {
      const text = asString(part.text) ?? "";
      parts.push({ type: "text", text });
    } else if (part.type === "input_image") {
      const imagePart = responsesImageToChatPart(part);
      if (!imagePart) {
        throw new UnsupportedTranslationError(
          "当前模型的 Chat Completions 兼容转换仅支持携带 image_url 的 input_image 内容块。",
        );
      }
      allText = false;
      parts.push(imagePart);
    } else {
      throw new UnsupportedTranslationError(
        `当前模型的 Chat Completions 兼容转换不支持用户消息内容块 type="${String(part.type ?? "")}"。`,
      );
    }
  }
  if (allText) return parts.map((part) => asString(part.text) ?? "").join("");
  return parts;
}

function responsesAssistantText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (!isRecord(part)) {
        throw new UnsupportedTranslationError(
          `当前模型的 Chat Completions 兼容转换不支持助手消息内容项（${typeof part}）。`,
        );
      }
      if (part.type === "output_text" || part.type === "text") {
        return asString(part.text) ?? "";
      }
      if (part.type === "refusal") return asString(part.refusal) ?? "";
      throw new UnsupportedTranslationError(
        `当前模型的 Chat Completions 兼容转换不支持助手消息内容块 type="${String(part.type ?? "")}"。`,
      );
    })
    .join("");
}

function responsesSystemText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (!isRecord(part)) {
        throw new UnsupportedTranslationError(
          `当前模型的 Chat Completions 兼容转换不支持系统消息内容项（${typeof part}）。`,
        );
      }
      if (
        part.type === "input_text" ||
        part.type === "text" ||
        (part.type === undefined && typeof part.text === "string")
      ) {
        return asString(part.text) ?? "";
      }
      throw new UnsupportedTranslationError(
        `当前模型的 Chat Completions 兼容转换不支持系统消息内容块 type="${String(part.type ?? "")}"。`,
      );
    })
    .join("");
}

/** 将 OpenAI Responses 请求体转换为标准 Chat Completions 请求体。 */
export function responsesToChatCompletions(
  body: JsonObject,
  modelName: string,
): JsonObject {
  const messages: ChatMessage[] = [];
  const instructions = asString(body.instructions);
  if (instructions && instructions.length > 0) {
    messages.push({ role: "system", content: instructions });
  }

  let pendingAssistant: {
    texts: string[];
    reasonings: string[];
    toolCalls: ChatToolCall[];
  } | null = null;

  const ensureAssistant = () => {
    if (!pendingAssistant) {
      pendingAssistant = { texts: [], reasonings: [], toolCalls: [] };
    }
    return pendingAssistant;
  };

  const flushAssistant = () => {
    if (!pendingAssistant) return;
    const text = pendingAssistant.texts.join("");
    const reasoning = pendingAssistant.reasonings.join("\n");
    const toolCalls = pendingAssistant.toolCalls;
    messages.push({
      role: "assistant",
      content: text.length > 0 ? text : toolCalls.length > 0 ? null : "",
      ...(reasoning.length > 0 ? { reasoning_content: reasoning } : {}),
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    });
    pendingAssistant = null;
  };

  let pendingToolImages: JsonObject[] = [];
  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return;
    messages.push({ role: "user", content: pendingToolImages });
    pendingToolImages = [];
  };
  const pushUserWithPendingImages = (content: string | JsonObject[]) => {
    if (pendingToolImages.length === 0) {
      messages.push({ role: "user", content });
      return;
    }
    const trailing: JsonObject[] =
      typeof content === "string"
        ? content.length > 0
          ? [{ type: "text", text: content }]
          : []
        : content;
    messages.push({
      role: "user",
      content: [...pendingToolImages, ...trailing],
    });
    pendingToolImages = [];
  };

  if (typeof body.input === "string") {
    messages.push({ role: "user", content: body.input });
  } else if (Array.isArray(body.input)) {
    for (const rawItem of body.input) {
      if (typeof rawItem === "string") {
        flushAssistant();
        pushUserWithPendingImages(rawItem);
        continue;
      }
      if (!isRecord(rawItem)) continue;
      const itemType = asString(rawItem.type);
      const role = asString(rawItem.role);

      if (itemType === "reasoning") {
        flushToolImages();
        const text = responsesReasoningText(rawItem);
        if (text.length > 0) ensureAssistant().reasonings.push(text);
        continue;
      }
      if (itemType === "function_call") {
        flushToolImages();
        const name = asString(rawItem.name);
        if (!name) continue;
        const callId =
          asString(rawItem.call_id) ??
          asString(rawItem.id) ??
          `call_${randomUUID()}`;
        ensureAssistant().toolCalls.push({
          id: callId,
          type: "function",
          function: {
            name,
            arguments: serializeJson(rawItem.arguments, "{}"),
          },
        });
        continue;
      }
      if (itemType === "function_call_output") {
        flushAssistant();
        const callId = asString(rawItem.call_id) ?? "";
        const extracted = extractResponsesToolOutput(rawItem.output, callId);
        messages.push({
          role: "tool",
          tool_call_id: callId,
          content: extracted.content,
        });
        if (extracted.imageParts.length > 0) {
          pendingToolImages.push(...extracted.imageParts);
        }
        continue;
      }
      if (role === "assistant") {
        flushToolImages();
        const text = responsesAssistantText(rawItem.content);
        ensureAssistant().texts.push(text);
        continue;
      }
      if (role === "system" || role === "developer") {
        flushAssistant();
        flushToolImages();
        messages.push({
          role: "system",
          content: responsesSystemText(rawItem.content),
        });
        continue;
      }
      if (role === "user") {
        flushAssistant();
        pushUserWithPendingImages(responsesUserContent(rawItem.content));
        continue;
      }
      if (itemType !== undefined || role !== undefined) {
        throw new UnsupportedTranslationError(
          `当前模型的 Chat Completions 兼容转换不支持 input 项（type="${itemType ?? ""}", role="${role ?? ""}"）。`,
        );
      }
    }
    flushAssistant();
    flushToolImages();
  }

  const out: JsonObject = { model: modelName, messages };

  if (Array.isArray(body.tools)) {
    const tools: JsonObject[] = [];
    for (const rawTool of body.tools) {
      if (!isRecord(rawTool) || rawTool.type !== "function") {
        const kind = isRecord(rawTool)
          ? String(rawTool.type ?? "")
          : typeof rawTool;
        throw new UnsupportedTranslationError(
          `当前模型的 Chat Completions 兼容转换仅支持 function 工具，不支持 type="${kind}"。`,
        );
      }
      const fn = isRecord(rawTool.function) ? rawTool.function : rawTool;
      const name = asString(fn.name)?.trim();
      if (!name) {
        throw new UnsupportedTranslationError(
          "请求参数 tools 中的 function 工具缺少非空 name。",
        );
      }
      const description = asString(fn.description);
      tools.push({
        type: "function",
        function: {
          name,
          ...(description !== undefined ? { description } : {}),
          parameters: isRecord(fn.parameters)
            ? fn.parameters
            : { type: "object", properties: {} },
          ...(typeof fn.strict === "boolean" ? { strict: fn.strict } : {}),
        },
      });
    }
    if (tools.length > 0) out.tools = tools;
  }

  if (body.tool_choice !== undefined && body.tool_choice !== null) {
    if (
      body.tool_choice === "auto" ||
      body.tool_choice === "none" ||
      body.tool_choice === "required"
    ) {
      out.tool_choice = body.tool_choice;
    } else if (
      isRecord(body.tool_choice) &&
      body.tool_choice.type === "function"
    ) {
      const name = (
        asString(body.tool_choice.name) ??
        (isRecord(body.tool_choice.function)
          ? asString(body.tool_choice.function.name)
          : undefined)
      )?.trim();
      if (!name) {
        throw new UnsupportedTranslationError(
          "请求参数 tool_choice (function) 必须提供非空 name。",
        );
      }
      out.tool_choice = { type: "function", function: { name } };
    } else {
      const kind = isRecord(body.tool_choice)
        ? String(body.tool_choice.type ?? "")
        : String(body.tool_choice);
      throw new UnsupportedTranslationError(
        `当前模型的 Chat Completions 兼容转换不支持 tool_choice="${kind}"。`,
      );
    }
  }

  if (typeof body.max_output_tokens === "number") {
    out.max_tokens = body.max_output_tokens;
  }
  for (const key of [
    "temperature",
    "top_p",
    "parallel_tool_calls",
    "user",
    "stop",
    "seed",
  ] as const) {
    if (body[key] !== undefined) out[key] = body[key];
  }
  if (isRecord(body.reasoning) && typeof body.reasoning.effort === "string") {
    out.reasoning_effort = body.reasoning.effort;
  }
  const responseFormat = translateResponsesTextFormat(body.text);
  if (responseFormat) {
    out.response_format = responseFormat;
  }
  if (body.stream === true) {
    out.stream = true;
    out.stream_options = isRecord(body.stream_options)
      ? { ...body.stream_options, include_usage: true }
      : { include_usage: true };
  }

  return isDeepSeekModelName(modelName) ? withToolTurnReasoning(out) : out;
}

function extractAnthropicToolResult(
  content: unknown,
  isError: unknown,
  toolUseId: string,
): { content: string; imageParts: JsonObject[] } {
  const imageParts: JsonObject[] = [];
  let text: string;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const segments: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        segments.push(block);
        continue;
      }
      if (!isRecord(block)) continue;
      if (block.type === "text") {
        segments.push(asString(block.text) ?? "");
      } else if (block.type === "image") {
        const part = anthropicImageToChatPart(block);
        if (!part) {
          throw new UnsupportedTranslationError(
            "当前模型的 Chat Completions 兼容转换仅支持 tool_result 中 base64 或 url 来源的图片块。",
          );
        }
        imageParts.push(part);
      } else if (block.type === "document") {
        throw new UnsupportedTranslationError(
          "当前模型的 Chat Completions 兼容转换不支持 tool_result 中的 document 内容块。",
        );
      } else {
        segments.push(serializeJson(block, ""));
      }
    }
    if (imageParts.length > 0) {
      segments.push(
        toolUseId
          ? `[${imageParts.length} image(s) attached in the following user message for tool_result ${toolUseId}]`
          : `[${imageParts.length} image(s) attached in the following user message]`,
      );
    }
    text = segments.filter((segment) => segment.length > 0).join("\n");
  } else if (isRecord(content) && content.type === "image") {
    const part = anthropicImageToChatPart(content);
    if (!part) {
      throw new UnsupportedTranslationError(
        "当前模型的 Chat Completions 兼容转换仅支持 tool_result 中 base64 或 url 来源的图片块。",
      );
    }
    imageParts.push(part);
    text = toolUseId
      ? `[1 image(s) attached in the following user message for tool_result ${toolUseId}]`
      : "[1 image(s) attached in the following user message]";
  } else if (isRecord(content) && content.type === "document") {
    throw new UnsupportedTranslationError(
      "当前模型的 Chat Completions 兼容转换不支持 tool_result 中的 document 内容块。",
    );
  } else {
    text = serializeJson(content, "");
  }
  const labeledImages: JsonObject[] =
    imageParts.length > 0
      ? [
          {
            type: "text",
            text: toolUseId
              ? `Attached image(s) returned by tool_result (${toolUseId}):`
              : "Attached image(s) returned by tool_result:",
          },
          ...imageParts,
        ]
      : [];
  return {
    content:
      isError === true && !text.startsWith("Error:") ? `Error: ${text}` : text,
    imageParts: labeledImages,
  };
}

/** 将 Anthropic Messages 请求体转换为标准 Chat Completions 请求体。 */
export function messagesToChatCompletions(
  body: JsonObject,
  modelName: string,
): JsonObject {
  const messages: ChatMessage[] = [];
  if (typeof body.system === "string" && body.system.length > 0) {
    messages.push({ role: "system", content: body.system });
  } else if (Array.isArray(body.system)) {
    const joined = body.system
      .map((block) => {
        if (typeof block === "string") return block;
        if (isRecord(block) && block.type === "text") {
          return asString(block.text) ?? "";
        }
        const kind = isRecord(block) ? String(block.type ?? "") : typeof block;
        throw new UnsupportedTranslationError(
          `当前模型的 Chat Completions 兼容转换不支持 system 内容块 type="${kind}"。`,
        );
      })
      .filter((text) => text.length > 0)
      .join("\n\n");
    if (joined.length > 0) messages.push({ role: "system", content: joined });
  }

  if (Array.isArray(body.messages)) {
    for (const rawMessage of body.messages) {
      if (!isRecord(rawMessage)) continue;
      const role = asString(rawMessage.role);
      const content = rawMessage.content;
      if (role === "user") {
        if (typeof content === "string") {
          messages.push({ role: "user", content });
          continue;
        }
        if (!Array.isArray(content)) continue;
        const toolResults: ChatMessage[] = [];
        const toolImageParts: JsonObject[] = [];
        const parts: JsonObject[] = [];
        let allText = true;
        for (const block of content) {
          if (typeof block === "string") {
            parts.push({ type: "text", text: block });
            continue;
          }
          if (!isRecord(block)) {
            throw new UnsupportedTranslationError(
              `当前模型的 Chat Completions 兼容转换不支持用户消息内容项（${typeof block}）。`,
            );
          }
          if (block.type === "tool_result") {
            const toolUseId = asString(block.tool_use_id) ?? "";
            const extracted = extractAnthropicToolResult(
              block.content,
              block.is_error,
              toolUseId,
            );
            toolResults.push({
              role: "tool",
              tool_call_id: toolUseId,
              content: extracted.content,
            });
            if (extracted.imageParts.length > 0) {
              allText = false;
              toolImageParts.push(...extracted.imageParts);
            }
          } else if (block.type === "text") {
            parts.push({ type: "text", text: asString(block.text) ?? "" });
          } else if (block.type === "image") {
            const imagePart = anthropicImageToChatPart(block);
            if (!imagePart) {
              throw new UnsupportedTranslationError(
                "当前模型的 Chat Completions 兼容转换仅支持 base64 或 url 来源的图片块。",
              );
            }
            allText = false;
            parts.push(imagePart);
          } else {
            throw new UnsupportedTranslationError(
              `当前模型的 Chat Completions 兼容转换不支持用户消息内容块 type="${String(block.type ?? "")}"。`,
            );
          }
        }
        // OpenAI Chat Completions 要求 tool 消息紧贴在上一条 assistant tool_calls 之后；
        // tool_result 中的图片随后置入关联 user 消息的 image_url 片段，兼容不支持多模态 tool 消息的上游。
        messages.push(...toolResults);
        const combinedParts = [...toolImageParts, ...parts];
        if (combinedParts.length > 0) {
          messages.push({
            role: "user",
            content: allText
              ? combinedParts.map((part) => asString(part.text) ?? "").join("")
              : combinedParts,
          });
        }
      } else if (role === "assistant") {
        if (typeof content === "string") {
          messages.push({ role: "assistant", content });
          continue;
        }
        if (!Array.isArray(content)) continue;
        const thinkings: string[] = [];
        const texts: string[] = [];
        const toolCalls: ChatToolCall[] = [];
        for (const block of content) {
          if (typeof block === "string") {
            texts.push(block);
            continue;
          }
          if (!isRecord(block)) {
            throw new UnsupportedTranslationError(
              `当前模型的 Chat Completions 兼容转换不支持助手消息内容项（${typeof block}）。`,
            );
          }
          if (block.type === "thinking") {
            const thinking = asString(block.thinking);
            if (thinking) thinkings.push(thinking);
          } else if (block.type === "redacted_thinking") {
            // 加密思考块无法在跨厂商 Chat Completions 中解码，安全忽略元数据。
          } else if (block.type === "text") {
            const text = asString(block.text);
            if (text) texts.push(text);
          } else if (block.type === "tool_use") {
            const name = asString(block.name);
            if (!name) continue;
            toolCalls.push({
              id: asString(block.id) ?? `toolu_${randomUUID()}`,
              type: "function",
              function: {
                name,
                arguments: serializeJson(block.input, "{}"),
              },
            });
          } else {
            throw new UnsupportedTranslationError(
              `当前模型的 Chat Completions 兼容转换不支持助手消息内容块 type="${String(block.type ?? "")}"。`,
            );
          }
        }
        const text = texts.join("");
        const reasoning = thinkings.join("\n");
        messages.push({
          role: "assistant",
          content: text.length > 0 ? text : toolCalls.length > 0 ? null : "",
          ...(reasoning.length > 0 ? { reasoning_content: reasoning } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        });
      } else {
        throw new UnsupportedTranslationError(
          `当前模型的 Chat Completions 兼容转换不支持消息角色 "${String(rawMessage.role ?? "")}"。`,
        );
      }
    }
  }

  const out: JsonObject = { model: modelName, messages };

  if (Array.isArray(body.tools)) {
    const tools: JsonObject[] = [];
    for (const rawTool of body.tools) {
      if (!isRecord(rawTool)) {
        throw new UnsupportedTranslationError(
          "请求参数 tools 中的每一项必须是对象。",
        );
      }
      const toolType = rawTool.type;
      if (toolType !== undefined && toolType !== "custom") {
        throw new UnsupportedTranslationError(
          `当前模型的 Chat Completions 兼容转换不支持工具类型 "${String(toolType)}"。`,
        );
      }
      const name = asString(rawTool.name)?.trim();
      if (!name) {
        throw new UnsupportedTranslationError(
          "请求参数 tools 中的工具缺少非空 name。",
        );
      }
      const description = asString(rawTool.description);
      tools.push({
        type: "function",
        function: {
          name,
          ...(description !== undefined ? { description } : {}),
          parameters: isRecord(rawTool.input_schema)
            ? rawTool.input_schema
            : { type: "object", properties: {} },
        },
      });
    }
    if (tools.length > 0) out.tools = tools;
  }

  if (body.tool_choice !== undefined && body.tool_choice !== null) {
    if (!isRecord(body.tool_choice)) {
      throw new UnsupportedTranslationError(
        "请求参数 tool_choice 必须是对象。",
      );
    }
    const choiceType = asString(body.tool_choice.type);
    if (choiceType === "auto" || choiceType === "none") {
      out.tool_choice = choiceType;
    } else if (choiceType === "any") {
      out.tool_choice = "required";
    } else if (choiceType === "tool") {
      const name = asString(body.tool_choice.name)?.trim();
      if (!name) {
        throw new UnsupportedTranslationError(
          "请求参数 tool_choice (tool) 必须提供非空 name。",
        );
      }
      out.tool_choice = { type: "function", function: { name } };
    } else {
      throw new UnsupportedTranslationError(
        `当前模型的 Chat Completions 兼容转换不支持 tool_choice.type="${String(body.tool_choice.type ?? "")}"。`,
      );
    }
    if (body.tool_choice.disable_parallel_tool_use === true) {
      out.parallel_tool_calls = false;
    }
  }

  const rawAnthropicFormat =
    body.output_format ??
    (isRecord(body.output_config) ? body.output_config.format : undefined);
  const anthropicResponseFormat =
    translateAnthropicOutputFormat(rawAnthropicFormat);
  if (anthropicResponseFormat) {
    out.response_format = anthropicResponseFormat;
  }

  for (const key of ["max_tokens", "temperature", "top_p"] as const) {
    if (body[key] !== undefined) out[key] = body[key];
  }
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    out.stop = body.stop_sequences;
  }
  if (isRecord(body.metadata) && typeof body.metadata.user_id === "string") {
    out.user = body.metadata.user_id;
  }
  if (body.stream === true) {
    out.stream = true;
    out.stream_options = { include_usage: true };
  }

  return isDeepSeekModelName(modelName) ? withToolTurnReasoning(out) : out;
}

export function translateRequestToChatCompletions(
  wire: ModelWire,
  body: JsonObject,
  modelName: string,
): JsonObject {
  return wire === "responses"
    ? responsesToChatCompletions(body, modelName)
    : messagesToChatCompletions(body, modelName);
}

// ---------------------------------------------------------------------------------------------
// Usage 转换（不伪造上游未返回的字段）
// ---------------------------------------------------------------------------------------------

export function chatUsageToResponses(raw: unknown): JsonObject | undefined {
  const usage = chatCompletionsUsage(raw);
  if (!usage) return undefined;
  const out: JsonObject = {};
  if (usage.inputTokens?.total !== undefined) {
    out.input_tokens = usage.inputTokens.total;
  }
  if (usage.inputTokens?.cacheRead !== undefined) {
    out.input_tokens_details = { cached_tokens: usage.inputTokens.cacheRead };
  }
  if (usage.outputTokens?.total !== undefined) {
    out.output_tokens = usage.outputTokens.total;
  }
  if (usage.outputTokens?.reasoning !== undefined) {
    out.output_tokens_details = {
      reasoning_tokens: usage.outputTokens.reasoning,
    };
  }
  if (usage.totalTokens !== undefined) {
    out.total_tokens = usage.totalTokens;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Anthropic Messages 的 `input_tokens` 不含 `cache_read_input_tokens`，而 Chat Completions 的
 * `prompt_tokens` 已包含 `cached_tokens`；这里做下界裁剪差值，避免下游统计重复计入缓存命中 token。
 */
export function chatUsageToMessages(raw: unknown): JsonObject | undefined {
  const usage = chatCompletionsUsage(raw);
  if (!usage) return undefined;
  const out: JsonObject = {};
  const totalInput = usage.inputTokens?.total;
  const cached = usage.inputTokens?.cacheRead;
  if (cached !== undefined) {
    const safeCached =
      totalInput !== undefined ? Math.min(cached, totalInput) : cached;
    out.cache_read_input_tokens = safeCached;
    if (totalInput !== undefined) {
      out.input_tokens = Math.max(0, totalInput - safeCached);
    }
  } else if (totalInput !== undefined) {
    out.input_tokens = totalInput;
  }
  if (usage.outputTokens?.total !== undefined) {
    out.output_tokens = usage.outputTokens.total;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function mapStopReasonForMessages(
  finishReason: string | null,
  hasToolCalls: boolean,
): "tool_use" | "max_tokens" | "end_turn" {
  if (finishReason === "tool_calls" || finishReason === "function_call") {
    return "tool_use";
  }
  if (finishReason === "length") return "max_tokens";
  if (finishReason === "stop" || finishReason === "content_filter") {
    return hasToolCalls ? "tool_use" : "end_turn";
  }
  return hasToolCalls ? "tool_use" : "end_turn";
}

function extractChatToolCalls(message: JsonObject | undefined): ChatToolCall[] {
  if (!message || !Array.isArray(message.tool_calls)) return [];
  const out: ChatToolCall[] = [];
  for (const raw of message.tool_calls) {
    if (!isRecord(raw) || !isRecord(raw.function)) continue;
    const name = asString(raw.function.name);
    if (!name) continue;
    out.push({
      id: asString(raw.id)?.trim() || `call_${randomUUID()}`,
      type: "function",
      function: {
        name,
        arguments: serializeJson(raw.function.arguments, "{}"),
      },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// 非流式响应转换
// ---------------------------------------------------------------------------------------------

export function chatCompletionsToResponses(
  chatBody: JsonObject,
  fallbackModel: string,
): JsonObject {
  const rawId = asString(chatBody.id);
  const id = rawId
    ? `resp_${rawId.replace(/^resp_/, "")}`
    : `resp_${randomUUID()}`;
  const model = asString(chatBody.model) ?? fallbackModel;
  const createdAt =
    typeof chatBody.created === "number"
      ? chatBody.created
      : Math.floor(Date.now() / 1000);
  const choices = Array.isArray(chatBody.choices) ? chatBody.choices : [];
  const firstChoice = isRecord(choices[0]) ? choices[0] : undefined;
  const message = isRecord(firstChoice?.message)
    ? firstChoice.message
    : undefined;
  const finishReason = asString(firstChoice?.finish_reason) ?? null;

  const reasoning = reasoningFrom(message);
  const text = textFromChatContent(message?.content);
  const refusal = refusalFrom(message);
  const toolCalls = extractChatToolCalls(message);

  const output: JsonObject[] = [];
  if (reasoning !== undefined) {
    output.push({
      id: `rs_${randomUUID()}`,
      type: "reasoning",
      status: "completed",
      summary: [{ type: "summary_text", text: reasoning }],
    });
  }
  const messageContent: JsonObject[] = [];
  if (text.length > 0) {
    messageContent.push({ type: "output_text", text, annotations: [] });
  }
  if (refusal !== undefined) {
    messageContent.push({ type: "refusal", refusal });
  }
  if (
    messageContent.length === 0 &&
    toolCalls.length === 0 &&
    reasoning === undefined
  ) {
    messageContent.push({ type: "output_text", text: "", annotations: [] });
  }
  if (messageContent.length > 0) {
    output.push({
      id: `msg_${randomUUID()}`,
      type: "message",
      status: "completed",
      role: "assistant",
      content: messageContent,
    });
  }
  for (const call of toolCalls) {
    output.push({
      id: `fc_${randomUUID()}`,
      type: "function_call",
      status: "completed",
      call_id: call.id,
      name: call.function.name,
      arguments: call.function.arguments,
    });
  }

  const incomplete =
    finishReason === "length"
      ? { reason: "max_output_tokens" }
      : finishReason === "content_filter"
        ? { reason: "content_filter" }
        : null;
  const usage = chatUsageToResponses(chatBody.usage);

  return {
    id,
    object: "response",
    created_at: createdAt,
    status: incomplete ? "incomplete" : "completed",
    incomplete_details: incomplete,
    model,
    output,
    output_text: text,
    ...(usage ? { usage } : {}),
  };
}

export function chatCompletionsToMessages(
  chatBody: JsonObject,
  fallbackModel: string,
): JsonObject {
  const rawId = asString(chatBody.id);
  const id = rawId
    ? `msg_${rawId.replace(/^msg_/, "")}`
    : `msg_${randomUUID()}`;
  const model = asString(chatBody.model) ?? fallbackModel;
  const choices = Array.isArray(chatBody.choices) ? chatBody.choices : [];
  const firstChoice = isRecord(choices[0]) ? choices[0] : undefined;
  const message = isRecord(firstChoice?.message)
    ? firstChoice.message
    : undefined;
  const finishReason = asString(firstChoice?.finish_reason) ?? null;

  const reasoning = reasoningFrom(message);
  const text = textFromChatContent(message?.content);
  const refusal = refusalFrom(message);
  const toolCalls = extractChatToolCalls(message);

  const content: JsonObject[] = [];
  if (reasoning !== undefined) {
    content.push({ type: "thinking", thinking: reasoning });
  }
  if (text.length > 0) {
    content.push({ type: "text", text });
  }
  if (refusal !== undefined) {
    content.push({ type: "text", text: refusal });
  }
  for (const call of toolCalls) {
    content.push({
      type: "tool_use",
      id: call.id,
      name: call.function.name,
      input: parseToolArguments(call.function.arguments),
    });
  }

  const usage = chatUsageToMessages(chatBody.usage);
  return {
    id,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: mapStopReasonForMessages(finishReason, toolCalls.length > 0),
    stop_sequence: null,
    ...(usage ? { usage } : {}),
  };
}

export function translateResponseFromChatCompletions(
  wire: ModelWire,
  chatBody: JsonObject,
  fallbackModel: string,
): JsonObject {
  return wire === "responses"
    ? chatCompletionsToResponses(chatBody, fallbackModel)
    : chatCompletionsToMessages(chatBody, fallbackModel);
}

/** 将上游 Chat Completions 的 HTTP >= 400 错误体转换为 Anthropic 错误包（Responses 侧保持原样）。 */
export function translateErrorFromChatCompletions(
  wire: ModelWire,
  status: number,
  rawText: string,
): string {
  if (wire !== "messages") return rawText;
  let message = rawText.trim() || `Upstream model error (HTTP ${status}).`;
  let kind =
    status === 401
      ? "authentication_error"
      : status === 403
        ? "permission_error"
        : status === 429
          ? "rate_limit_error"
          : status >= 400 && status < 500
            ? "invalid_request_error"
            : "api_error";
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (isRecord(parsed)) {
      if (parsed.type === "error" && isRecord(parsed.error)) return rawText;
      if (isRecord(parsed.error)) {
        const innerMsg = asString(parsed.error.message);
        if (innerMsg) message = innerMsg;
        const innerType = asString(parsed.error.type);
        if (
          innerType === "authentication_error" ||
          innerType === "permission_error" ||
          innerType === "invalid_request_error" ||
          innerType === "rate_limit_error" ||
          innerType === "api_error"
        ) {
          kind = innerType;
        }
      }
    }
  } catch {
    // 非 JSON 错误文本保留截断后的原文说明。
  }
  return JSON.stringify({ type: "error", error: { type: kind, message } });
}

// ---------------------------------------------------------------------------------------------
// 流式 SSE 转换
// ---------------------------------------------------------------------------------------------

function formatSse(eventName: string, payload: JsonObject): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

export type ChatStreamTranslator = {
  /** 喂入一段 UTF-8 解码后的上游 SSE 文本，返回应立即推送给客户端的 SSE 文本。 */
  push(chunk: string): string;
  /** 上游 EOF 时调用，刷新残余缓冲并输出收尾事件（或未完整结束时的 incomplete/error 事件）。 */
  finish(): string;
};

type BufferedTool = {
  slot: number;
  itemId: string;
  outputIndex: number | null;
  callId: string;
  hasExplicitId: boolean;
  name: string;
  arguments: string;
  added: boolean;
  pendingArgs: string;
};

function mergeRawUsage(
  earlier: JsonObject | undefined,
  later: unknown,
): JsonObject | undefined {
  if (!isRecord(later)) return earlier;
  const merged: JsonObject = { ...(earlier ?? {}) };
  for (const [key, value] of Object.entries(later)) {
    if (value !== undefined && value !== null) merged[key] = value;
  }
  return merged;
}

export function createChatStreamTranslator(
  wire: ModelWire,
  fallbackModel: string,
): ChatStreamTranslator {
  let pending = "";
  let finalized = false;
  let started = false;
  let responseId =
    wire === "responses" ? `resp_${randomUUID()}` : `msg_${randomUUID()}`;
  let model = fallbackModel;
  const createdAt = Math.floor(Date.now() / 1000);
  let finishReason: string | null = null;
  let rawUsage: JsonObject | undefined;
  let nextIndex = 0;

  // Responses 流状态
  let reasoningItem: { id: string; outputIndex: number; text: string } | null =
    null;
  type ResponsesMessagePart = {
    contentIndex: number;
    kind: "output_text" | "refusal";
    text: string;
  };
  let messageItem: {
    id: string;
    outputIndex: number;
    nextContentIndex: number;
    textPart: ResponsesMessagePart | null;
    refusalPart: ResponsesMessagePart | null;
  } | null = null;
  const toolsBySlot = new Map<number, BufferedTool>();

  // Messages 流状态（thinking/text/refusal 实时输出；tool_calls 按 slot 聚合后在收尾按 index 顺序输出，防止交错分片破坏 Anthropic 块序）
  let openBlock: {
    index: number;
    kind: "thinking" | "text" | "refusal";
  } | null = null;

  const ensureResponsesMessage = (out: string[]) => {
    if (!messageItem) {
      messageItem = {
        id: `msg_${randomUUID()}`,
        outputIndex: nextIndex,
        nextContentIndex: 0,
        textPart: null,
        refusalPart: null,
      };
      nextIndex += 1;
      out.push(
        formatSse("response.output_item.added", {
          type: "response.output_item.added",
          output_index: messageItem.outputIndex,
          item: {
            id: messageItem.id,
            type: "message",
            status: "in_progress",
            role: "assistant",
            content: [],
          },
        }),
      );
    }
    return messageItem;
  };

  const ensureResponsesStarted = (out: string[]) => {
    if (started) return;
    started = true;
    out.push(
      formatSse("response.created", {
        type: "response.created",
        response: {
          id: responseId,
          object: "response",
          created_at: createdAt,
          status: "in_progress",
          model,
          output: [],
        },
      }),
    );
  };

  const ensureMessagesStarted = (out: string[]) => {
    if (started) return;
    started = true;
    const initialUsage = chatUsageToMessages(rawUsage) ?? {};
    out.push(
      formatSse("message_start", {
        type: "message_start",
        message: {
          id: responseId,
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: initialUsage,
        },
      }),
    );
  };

  const closeOpenMessageBlock = (out: string[]) => {
    if (!openBlock) return;
    out.push(
      formatSse("content_block_stop", {
        type: "content_block_stop",
        index: openBlock.index,
      }),
    );
    openBlock = null;
  };

  const emitResponsesToolAdded = (tool: BufferedTool, out: string[]) => {
    if (tool.added) return;
    tool.added = true;
    tool.outputIndex = nextIndex;
    nextIndex += 1;
    out.push(
      formatSse("response.output_item.added", {
        type: "response.output_item.added",
        output_index: tool.outputIndex,
        item: {
          id: tool.itemId,
          type: "function_call",
          status: "in_progress",
          call_id: tool.callId,
          name: tool.name || "unknown",
          arguments: "",
        },
      }),
    );
    if (tool.pendingArgs.length > 0) {
      out.push(
        formatSse("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          item_id: tool.itemId,
          output_index: tool.outputIndex,
          delta: tool.pendingArgs,
        }),
      );
      tool.pendingArgs = "";
    }
  };

  const handleChunk = (data: JsonObject, out: string[]) => {
    if (!started) {
      const id = asString(data.id);
      if (id) {
        responseId =
          wire === "responses"
            ? `resp_${id.replace(/^resp_/, "")}`
            : `msg_${id.replace(/^msg_/, "")}`;
      }
    }
    const chunkModel = asString(data.model);
    if (chunkModel) model = chunkModel;
    rawUsage = mergeRawUsage(rawUsage, data.usage);

    const choices = Array.isArray(data.choices) ? data.choices : [];
    const first = isRecord(choices[0]) ? choices[0] : undefined;
    if (!first) return;

    const reason = asString(first.finish_reason);
    if (reason !== undefined) finishReason = reason;

    const delta = isRecord(first.delta) ? first.delta : undefined;
    if (!delta) return;

    const reasoningDelta = reasoningFrom(delta);
    const textDelta = asString(delta.content);
    const refusalDelta = refusalFrom(delta);
    const rawToolDeltas = Array.isArray(delta.tool_calls)
      ? delta.tool_calls
      : [];

    if (wire === "responses") {
      ensureResponsesStarted(out);
      if (reasoningDelta !== undefined) {
        if (!reasoningItem) {
          reasoningItem = {
            id: `rs_${randomUUID()}`,
            outputIndex: nextIndex,
            text: "",
          };
          nextIndex += 1;
          out.push(
            formatSse("response.output_item.added", {
              type: "response.output_item.added",
              output_index: reasoningItem.outputIndex,
              item: {
                id: reasoningItem.id,
                type: "reasoning",
                status: "in_progress",
                summary: [],
              },
            }),
          );
          out.push(
            formatSse("response.reasoning_summary_part.added", {
              type: "response.reasoning_summary_part.added",
              item_id: reasoningItem.id,
              output_index: reasoningItem.outputIndex,
              summary_index: 0,
              part: { type: "summary_text", text: "" },
            }),
          );
        }
        reasoningItem.text += reasoningDelta;
        out.push(
          formatSse("response.reasoning_summary_text.delta", {
            type: "response.reasoning_summary_text.delta",
            item_id: reasoningItem.id,
            output_index: reasoningItem.outputIndex,
            summary_index: 0,
            delta: reasoningDelta,
          }),
        );
      }

      if (textDelta !== undefined && textDelta.length > 0) {
        const item = ensureResponsesMessage(out);
        if (!item.textPart) {
          item.textPart = {
            contentIndex: item.nextContentIndex,
            kind: "output_text",
            text: "",
          };
          item.nextContentIndex += 1;
          out.push(
            formatSse("response.content_part.added", {
              type: "response.content_part.added",
              item_id: item.id,
              output_index: item.outputIndex,
              content_index: item.textPart.contentIndex,
              part: { type: "output_text", text: "", annotations: [] },
            }),
          );
        }
        item.textPart.text += textDelta;
        out.push(
          formatSse("response.output_text.delta", {
            type: "response.output_text.delta",
            item_id: item.id,
            output_index: item.outputIndex,
            content_index: item.textPart.contentIndex,
            delta: textDelta,
          }),
        );
      }

      if (refusalDelta !== undefined && refusalDelta.length > 0) {
        const item = ensureResponsesMessage(out);
        if (!item.refusalPart) {
          item.refusalPart = {
            contentIndex: item.nextContentIndex,
            kind: "refusal",
            text: "",
          };
          item.nextContentIndex += 1;
          out.push(
            formatSse("response.content_part.added", {
              type: "response.content_part.added",
              item_id: item.id,
              output_index: item.outputIndex,
              content_index: item.refusalPart.contentIndex,
              part: { type: "refusal", refusal: "" },
            }),
          );
        }
        item.refusalPart.text += refusalDelta;
        out.push(
          formatSse("response.refusal.delta", {
            type: "response.refusal.delta",
            item_id: item.id,
            output_index: item.outputIndex,
            content_index: item.refusalPart.contentIndex,
            delta: refusalDelta,
          }),
        );
      }

      for (const rawCall of rawToolDeltas) {
        if (!isRecord(rawCall)) continue;
        const slot =
          typeof rawCall.index === "number" &&
          Number.isInteger(rawCall.index) &&
          rawCall.index >= 0
            ? rawCall.index
            : toolsBySlot.size;
        let tool = toolsBySlot.get(slot);
        const rawId = asString(rawCall.id)?.trim() || undefined;
        if (!tool) {
          tool = {
            slot,
            itemId: `fc_${randomUUID()}`,
            outputIndex: null,
            callId: rawId ?? `call_${randomUUID()}`,
            hasExplicitId: rawId !== undefined && rawId.length > 0,
            name: "",
            arguments: "",
            added: false,
            pendingArgs: "",
          };
          toolsBySlot.set(slot, tool);
        } else if (rawId && !tool.hasExplicitId && !tool.added) {
          tool.callId = rawId;
          tool.hasExplicitId = true;
        }
        const fn = isRecord(rawCall.function) ? rawCall.function : undefined;
        const namePart = asString(fn?.name);
        if (namePart) tool.name += namePart;
        const argPart = asString(fn?.arguments);
        if (argPart) {
          tool.arguments += argPart;
          if (tool.added && tool.outputIndex !== null) {
            out.push(
              formatSse("response.function_call_arguments.delta", {
                type: "response.function_call_arguments.delta",
                item_id: tool.itemId,
                output_index: tool.outputIndex,
                delta: argPart,
              }),
            );
          } else {
            tool.pendingArgs += argPart;
          }
        }
        // 等到首批 arguments 或完整 name（非空且已有参数片段）到达后再发 added，兼容函数名被拆成两帧的上游。
        if (
          !tool.added &&
          tool.name.length > 0 &&
          tool.pendingArgs.length > 0
        ) {
          emitResponsesToolAdded(tool, out);
        }
      }
      return;
    }

    // Anthropic Messages 流输出
    ensureMessagesStarted(out);
    if (reasoningDelta !== undefined) {
      if (openBlock?.kind !== "thinking") {
        closeOpenMessageBlock(out);
        openBlock = { index: nextIndex, kind: "thinking" };
        nextIndex += 1;
        out.push(
          formatSse("content_block_start", {
            type: "content_block_start",
            index: openBlock.index,
            content_block: { type: "thinking", thinking: "" },
          }),
        );
      }
      out.push(
        formatSse("content_block_delta", {
          type: "content_block_delta",
          index: openBlock.index,
          delta: { type: "thinking_delta", thinking: reasoningDelta },
        }),
      );
    }

    if (textDelta !== undefined && textDelta.length > 0) {
      if (openBlock?.kind !== "text") {
        closeOpenMessageBlock(out);
        openBlock = { index: nextIndex, kind: "text" };
        nextIndex += 1;
        out.push(
          formatSse("content_block_start", {
            type: "content_block_start",
            index: openBlock.index,
            content_block: { type: "text", text: "" },
          }),
        );
      }
      out.push(
        formatSse("content_block_delta", {
          type: "content_block_delta",
          index: openBlock.index,
          delta: { type: "text_delta", text: textDelta },
        }),
      );
    }

    if (refusalDelta !== undefined && refusalDelta.length > 0) {
      if (openBlock?.kind !== "refusal") {
        closeOpenMessageBlock(out);
        openBlock = { index: nextIndex, kind: "refusal" };
        nextIndex += 1;
        out.push(
          formatSse("content_block_start", {
            type: "content_block_start",
            index: openBlock.index,
            content_block: { type: "text", text: "" },
          }),
        );
      }
      out.push(
        formatSse("content_block_delta", {
          type: "content_block_delta",
          index: openBlock.index,
          delta: { type: "text_delta", text: refusalDelta },
        }),
      );
    }

    for (const rawCall of rawToolDeltas) {
      if (!isRecord(rawCall)) continue;
      const slot =
        typeof rawCall.index === "number" &&
        Number.isInteger(rawCall.index) &&
        rawCall.index >= 0
          ? rawCall.index
          : toolsBySlot.size;
      let tool = toolsBySlot.get(slot);
      const rawId = asString(rawCall.id)?.trim() || undefined;
      if (!tool) {
        tool = {
          slot,
          itemId: `fc_${randomUUID()}`,
          outputIndex: null,
          callId: rawId ?? `toolu_${randomUUID()}`,
          hasExplicitId: rawId !== undefined && rawId.length > 0,
          name: "",
          arguments: "",
          added: false,
          pendingArgs: "",
        };
        toolsBySlot.set(slot, tool);
      } else if (rawId && !tool.hasExplicitId) {
        tool.callId = rawId;
        tool.hasExplicitId = true;
      }
      const fn = isRecord(rawCall.function) ? rawCall.function : undefined;
      const namePart = asString(fn?.name);
      if (namePart) tool.name += namePart;
      const argPart = asString(fn?.arguments);
      if (argPart) tool.arguments += argPart;
    }
  };

  const finalize = (sawTerminal: boolean, out: string[]) => {
    if (finalized) return;
    finalized = true;
    const sortedTools = [...toolsBySlot.values()].sort(
      (a, b) => a.slot - b.slot,
    );

    if (wire === "responses") {
      ensureResponsesStarted(out);
      const outputItems: { order: number; item: JsonObject }[] = [];
      if (reasoningItem) {
        const doneReasoning: JsonObject = {
          id: reasoningItem.id,
          type: "reasoning",
          status: sawTerminal ? "completed" : "incomplete",
          summary: [{ type: "summary_text", text: reasoningItem.text }],
        };
        out.push(
          formatSse("response.reasoning_summary_text.done", {
            type: "response.reasoning_summary_text.done",
            item_id: reasoningItem.id,
            output_index: reasoningItem.outputIndex,
            summary_index: 0,
            text: reasoningItem.text,
          }),
        );
        out.push(
          formatSse("response.reasoning_summary_part.done", {
            type: "response.reasoning_summary_part.done",
            item_id: reasoningItem.id,
            output_index: reasoningItem.outputIndex,
            summary_index: 0,
            part: { type: "summary_text", text: reasoningItem.text },
          }),
        );
        out.push(
          formatSse("response.output_item.done", {
            type: "response.output_item.done",
            output_index: reasoningItem.outputIndex,
            item: doneReasoning,
          }),
        );
        outputItems.push({
          order: reasoningItem.outputIndex,
          item: doneReasoning,
        });
      }
      if (messageItem) {
        const orderedParts = [messageItem.textPart, messageItem.refusalPart]
          .filter(
            (
              part,
            ): part is {
              contentIndex: number;
              kind: "output_text" | "refusal";
              text: string;
            } => part !== null,
          )
          .sort((a, b) => a.contentIndex - b.contentIndex);
        const doneContent: JsonObject[] = [];
        for (const part of orderedParts) {
          if (part.kind === "output_text") {
            const finalizedPart: JsonObject = {
              type: "output_text",
              text: part.text,
              annotations: [],
            };
            out.push(
              formatSse("response.output_text.done", {
                type: "response.output_text.done",
                item_id: messageItem.id,
                output_index: messageItem.outputIndex,
                content_index: part.contentIndex,
                text: part.text,
              }),
            );
            out.push(
              formatSse("response.content_part.done", {
                type: "response.content_part.done",
                item_id: messageItem.id,
                output_index: messageItem.outputIndex,
                content_index: part.contentIndex,
                part: finalizedPart,
              }),
            );
            doneContent.push(finalizedPart);
          } else {
            const finalizedPart: JsonObject = {
              type: "refusal",
              refusal: part.text,
            };
            out.push(
              formatSse("response.refusal.done", {
                type: "response.refusal.done",
                item_id: messageItem.id,
                output_index: messageItem.outputIndex,
                content_index: part.contentIndex,
                refusal: part.text,
              }),
            );
            out.push(
              formatSse("response.content_part.done", {
                type: "response.content_part.done",
                item_id: messageItem.id,
                output_index: messageItem.outputIndex,
                content_index: part.contentIndex,
                part: finalizedPart,
              }),
            );
            doneContent.push(finalizedPart);
          }
        }
        const doneMessage: JsonObject = {
          id: messageItem.id,
          type: "message",
          status: sawTerminal ? "completed" : "incomplete",
          role: "assistant",
          content: doneContent,
        };
        out.push(
          formatSse("response.output_item.done", {
            type: "response.output_item.done",
            output_index: messageItem.outputIndex,
            item: doneMessage,
          }),
        );
        outputItems.push({ order: messageItem.outputIndex, item: doneMessage });
      }
      for (const tool of sortedTools) {
        emitResponsesToolAdded(tool, out);
        const outputIndex = tool.outputIndex ?? 0;
        const doneCall: JsonObject = {
          id: tool.itemId,
          type: "function_call",
          status: sawTerminal ? "completed" : "incomplete",
          call_id: tool.callId,
          name: tool.name || "unknown",
          arguments: tool.arguments,
        };
        out.push(
          formatSse("response.function_call_arguments.done", {
            type: "response.function_call_arguments.done",
            item_id: tool.itemId,
            output_index: outputIndex,
            arguments: tool.arguments,
          }),
        );
        out.push(
          formatSse("response.output_item.done", {
            type: "response.output_item.done",
            output_index: outputIndex,
            item: doneCall,
          }),
        );
        outputItems.push({ order: outputIndex, item: doneCall });
      }
      outputItems.sort((a, b) => a.order - b.order);
      const incompleteDetails = !sawTerminal
        ? { reason: "stream_interrupted" }
        : finishReason === "length"
          ? { reason: "max_output_tokens" }
          : finishReason === "content_filter"
            ? { reason: "content_filter" }
            : null;
      const eventType = incompleteDetails
        ? "response.incomplete"
        : "response.completed";
      const usage = chatUsageToResponses(rawUsage);
      out.push(
        formatSse(eventType, {
          type: eventType,
          response: {
            id: responseId,
            object: "response",
            created_at: createdAt,
            status: incompleteDetails ? "incomplete" : "completed",
            incomplete_details: incompleteDetails,
            model,
            output: outputItems.map((entry) => entry.item),
            output_text: messageItem?.textPart?.text ?? "",
            ...(usage ? { usage } : {}),
          },
        }),
      );
      return;
    }

    // Anthropic Messages 收尾：异常断流不伪造 message_stop，显式发送 error 事件。
    if (!sawTerminal) {
      out.push(
        formatSse("error", {
          type: "error",
          error: {
            type: "api_error",
            message: "上游模型流式响应在结束前意外中断。",
          },
        }),
      );
      return;
    }
    ensureMessagesStarted(out);
    closeOpenMessageBlock(out);
    for (const tool of sortedTools) {
      const index = nextIndex;
      nextIndex += 1;
      out.push(
        formatSse("content_block_start", {
          type: "content_block_start",
          index,
          content_block: {
            type: "tool_use",
            id: tool.callId,
            name: tool.name || "unknown",
            input: {},
          },
        }),
      );
      if (tool.arguments.length > 0) {
        out.push(
          formatSse("content_block_delta", {
            type: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json: tool.arguments },
          }),
        );
      }
      out.push(
        formatSse("content_block_stop", {
          type: "content_block_stop",
          index,
        }),
      );
    }
    const usage = chatUsageToMessages(rawUsage);
    out.push(
      formatSse("message_delta", {
        type: "message_delta",
        delta: {
          stop_reason: mapStopReasonForMessages(
            finishReason,
            sortedTools.length > 0,
          ),
          stop_sequence: null,
        },
        ...(usage ? { usage } : {}),
      }),
    );
    out.push(formatSse("message_stop", { type: "message_stop" }));
  };

  const processLine = (line: string, out: string[]) => {
    if (finalized) return;
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const payload = trimmed.slice(5).trim();
    if (!payload) return;
    if (payload === "[DONE]") {
      finalize(finishReason !== null, out);
      return;
    }
    try {
      const parsed: unknown = JSON.parse(payload);
      if (isRecord(parsed)) handleChunk(parsed, out);
    } catch {
      // 非 JSON 数据行忽略，避免中断流转发。
    }
  };

  return {
    push(chunk) {
      if (finalized) return "";
      pending += chunk;
      const out: string[] = [];
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        processLine(pending.slice(0, newline), out);
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
      if (pending.length > MAX_SSE_LINE_CHARS) pending = "";
      return out.join("");
    },
    finish() {
      const out: string[] = [];
      if (pending.length > 0) {
        processLine(pending, out);
        pending = "";
      }
      finalize(finishReason !== null, out);
      return out.join("");
    },
  };
}
