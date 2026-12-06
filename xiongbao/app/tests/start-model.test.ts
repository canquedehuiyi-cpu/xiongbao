import { expect, test } from "bun:test";
import { startWithModel } from "@/lib/channels/start";
import type { ConversationModel } from "@/lib/models/queries";

/** A conversation started with a model and effort picked before it existed. */
function steps(saveFails = false) {
  const calls: string[] = [];
  return {
    calls,
    create: async () => {
      calls.push("create");
      return { id: "c-1" };
    },
    save: async (channelId: string, pick: ConversationModel) => {
      calls.push(`save ${channelId} ${pick.model} ${pick.effort}`);
      if (saveFails)
        throw new Error("That model isn't available. Pick another one.");
    },
    discard: async (channelId: string) => {
      calls.push(`discard ${channelId}`);
    },
    open: async (channelId: string) => {
      calls.push(`open ${channelId}`);
    },
  };
}

test("saves the model and effort before the conversation opens and sends its first message", async () => {
  const run = steps();
  await startWithModel({ pick: { model: "gpt-4o", effort: "high" }, ...run });
  expect(run.calls).toEqual(["create", "save c-1 gpt-4o high", "open c-1"]);
});

test("an effort on the default model is saved on its own", async () => {
  const run = steps();
  await startWithModel({ pick: { model: null, effort: "low" }, ...run });
  expect(run.calls).toEqual(["create", "save c-1 null low", "open c-1"]);
});

test("with no pick, nothing is saved", async () => {
  const run = steps();
  await startWithModel({ pick: null, ...run });
  await startWithModel({ pick: { model: null, effort: null }, ...run });
  expect(run.calls).toEqual(["create", "open c-1", "create", "open c-1"]);
});

test("a pick that cannot be saved discards the conversation, opens nothing, and says why", async () => {
  const run = steps(true);
  await expect(
    startWithModel({ pick: { model: "gpt-4o", effort: null }, ...run }),
  ).rejects.toThrow("That model isn't available. Pick another one.");
  expect(run.calls).toEqual(["create", "save c-1 gpt-4o null", "discard c-1"]);
});

/**
 * 新对话第一条消息带的附件：对话建好（模型也存好）之后、打开之前上传，上传好的附件随第一条消息交给对话。
 * 上传要求对话已经存在，所以只能排在建对话之后；又必须排在打开之前，因为打开就是发出第一条消息。
 */
function withFiles(uploadFails = false) {
  const run = steps();
  const opened: { channelId: string; attachments: unknown[] }[] = [];
  return {
    ...run,
    upload: async (channelId: string, files: readonly File[]) => {
      run.calls.push(
        `upload ${channelId} ${files.map((file) => file.name).join(",")}`,
      );
      if (uploadFails) throw new Error("「shot.png」没能上传，请重试。");
      return files.map((file) => ({ filename: file.name }));
    },
    open: async (channelId: string, attachments: unknown[] = []) => {
      run.calls.push(`open ${channelId}`);
      opened.push({ channelId, attachments });
    },
    opened,
  };
}

const shot = new File(["png"], "shot.png", { type: "image/png" });
const notes = new File(["hi"], "notes.txt", { type: "text/plain" });

test("files picked before the conversation existed are uploaded after it is made and before it opens", async () => {
  const run = withFiles();
  await startWithModel({
    pick: { model: "gpt-4o", effort: null },
    files: [shot, notes],
    ...run,
  });
  expect(run.calls).toEqual([
    "create",
    "save c-1 gpt-4o null",
    "upload c-1 shot.png,notes.txt",
    "open c-1",
  ]);
  expect(run.opened).toEqual([
    {
      channelId: "c-1",
      attachments: [{ filename: "shot.png" }, { filename: "notes.txt" }],
    },
  ]);
});

test("with no files, nothing is uploaded", async () => {
  const run = withFiles();
  await startWithModel({ pick: null, files: [], ...run });
  expect(run.calls).toEqual(["create", "open c-1"]);
  expect(run.opened).toEqual([{ channelId: "c-1", attachments: [] }]);
});

test("a file that cannot be uploaded discards the conversation, opens nothing, and says so", async () => {
  const run = withFiles(true);
  const started = startWithModel({ pick: null, files: [shot], ...run });
  await expect(started).rejects.toThrow("对话没有开始");
  await expect(started).rejects.toThrow("「shot.png」没能上传");
  expect(run.calls).toEqual(["create", "upload c-1 shot.png", "discard c-1"]);
  expect(run.opened).toEqual([]);
});
