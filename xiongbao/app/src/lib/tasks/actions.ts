import { client } from "../client";

export type TaskAction = {
  id: string;
  verb: "review" | "archive";
  /** 仅 `review` 使用：点名验收流水里哪一次交付，与最新交付不一致时由服务端返回 409。 */
  deliveryEventId?: string;
};

/** Reject HTTP refusals; leave transport failures unknown, without retrying writes. */
export function taskAction({
  id,
  verb,
  deliveryEventId,
}: TaskAction): Promise<Response> {
  const version = verb === "review" ? deliveryEventId?.trim() : undefined;
  return client(`/api/tasks/${encodeURIComponent(id)}/${verb}`, {
    method: "POST",
    ...(version ? { body: { deliveryEventId: version } } : {}),
    fallback:
      verb === "review" ? "查收失败，请稍后重试。" : "归档失败，请稍后重试。",
  });
}
