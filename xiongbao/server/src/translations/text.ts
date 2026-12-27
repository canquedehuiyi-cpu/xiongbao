import { createHash } from "node:crypto";

export {
  needsChinese,
  TRANSLATABLE_MAX_CHARACTERS,
  TRANSLATE_MAX_TEXTS,
  translationBatches,
} from "@xiongbao/shared/needs-chinese";

export function sourceHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
