import { z } from "zod";

/**
 * 工具参数写给模型看的那一份 JSON Schema。
 *
 * 按「交进来的参数」来写（`io: "input"`），不是按「解析完的参数」。zod 默认写后一种：有默认值的
 * 字段在解析完以后一定有，于是进了 `required`。可运行时拿这份 schema 核对模型的调用，模型照描述
 * 省略一个有默认值的字段（`button`、`count`、`mode`），就被「Invalid arguments」挡在工具外面，
 * 而且不说是哪个字段。工具自己的 zod 本来收得下这次调用。
 */
export function toolParameters(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
}
