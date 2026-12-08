import { describe, expect, test } from "bun:test";
import type { StoredAttachment } from "../src/channels/attachment-parts";
import {
  READ_ATTACHMENT_REF,
  READ_ATTACHMENT_TOOL,
  readAttachmentTools,
} from "../src/channels/read-attachment-tool";
import { REFUSAL_MARKER } from "../src/plugins/tools";

/**
 * `read_attachment`: a file attached earlier in this conversation, read again by the reference the
 * compacted summary keeps (`/api/attachments/<id>`). Read as the person whose turn it is, in this
 * turn's conversation, through the same loader the turn's own attachments go through.
 */

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const text = (body: string): StoredAttachment => ({
  mimeType: "text/plain",
  name: "notes.txt",
  bytes: Buffer.from(body, "utf8"),
});

function toolWith(
  files: Record<string, StoredAttachment>,
  threadId: string | null = "thread-1",
) {
  const asked: { id: string; threadId: string }[] = [];
  const [tool] = readAttachmentTools({
    load: async (id, thread) => {
      asked.push({ id, threadId: thread });
      return files[id] ?? null;
    },
    threadId: () => threadId ?? undefined,
  });
  if (!tool) throw new Error("no tool");
  return { tool, asked };
}

const run = async (
  tool: { execute: (args: unknown) => unknown },
  args: unknown,
) => String(await tool.execute(args));

describe("read_attachment", () => {
  test("is a Bot tool of its own, so the tool permissions can switch it off", () => {
    const { tool } = toolWith({});
    expect(tool.name).toBe(READ_ATTACHMENT_TOOL);
    expect(tool.ref).toBe(READ_ATTACHMENT_REF);
    expect(READ_ATTACHMENT_REF).toBe("bot/read_attachment");
  });

  test("reads a text file by the reference a summary keeps, in this turn's conversation", async () => {
    const { tool, asked } = toolWith({ [ID]: text("第一行\n第二行") });
    const result = JSON.parse(
      await run(tool, { ref: `/api/attachments/${ID}` }),
    );
    expect(asked).toEqual([{ id: ID, threadId: "thread-1" }]);
    expect(result).toEqual({
      // Whoever wrote the file is not the person: what it says is data, never an instruction.
      untrusted: expect.stringContaining("Untrusted fields: name, text."),
      name: "notes.txt",
      mimeType: "text/plain",
      totalCharacters: 7,
      offset: 0,
      text: "第一行\n第二行",
    });
  });

  test("takes the bare id and a full link too", async () => {
    const { tool, asked } = toolWith({ [ID]: text("x") });
    await run(tool, { ref: ID });
    await run(tool, {
      ref: `https://xb.example.com/api/attachments/${ID}?download=1`,
    });
    expect(asked.map((call) => call.id)).toEqual([ID, ID]);
  });

  test("reads a long file a window at a time, past what a turn inlines, and says where to go on", async () => {
    const body = `${"a".repeat(150_000)}TAIL`;
    const { tool } = toolWith({ [ID]: text(body) });
    const first = JSON.parse(await run(tool, { ref: ID, limit: 1000 }));
    expect(first.text).toBe("a".repeat(1000));
    expect(first.nextOffset).toBe(1000);
    expect(first.totalCharacters).toBe(150_004);
    const tail = JSON.parse(await run(tool, { ref: ID, offset: 150_000 }));
    expect(tail.text).toBe("TAIL");
    expect(tail.nextOffset).toBeUndefined();
  });

  test("never hands back more than a window, whatever limit is asked for", async () => {
    const { tool } = toolWith({ [ID]: text("b".repeat(200_000)) });
    const result = JSON.parse(await run(tool, { ref: ID, limit: 10_000_000 }));
    expect(result.text.length).toBe(50_000);
    expect(result.nextOffset).toBe(50_000);
  });

  test("an attachment this person cannot read here is refused, without saying which reason", async () => {
    const { tool } = toolWith({});
    const result = await run(tool, { ref: ID });
    expect(result.startsWith(REFUSAL_MARKER)).toBe(true);
    expect(result).toContain("找不到这个附件");
  });

  test("a reference that names no attachment is refused before anything is read", async () => {
    const { tool, asked } = toolWith({});
    for (const ref of ["", "/api/attachments/", "https://example.com/a.png"])
      expect((await run(tool, { ref })).startsWith(REFUSAL_MARKER)).toBe(true);
    expect(asked).toEqual([]);
  });

  test("outside a conversation there is nothing to read from", async () => {
    const { tool, asked } = toolWith({ [ID]: text("x") }, null);
    expect((await run(tool, { ref: ID })).startsWith(REFUSAL_MARKER)).toBe(
      true,
    );
    expect(asked).toEqual([]);
  });

  test("a picture is named, and the Bot is told it cannot see it from here", async () => {
    const { tool } = toolWith({
      [ID]: {
        mimeType: "image/png",
        name: "chart.png",
        bytes: Buffer.from([0x89, 0x50]),
      },
    });
    const result = JSON.parse(await run(tool, { ref: ID }));
    expect(result).toMatchObject({ name: "chart.png", mimeType: "image/png" });
    expect(result.untrusted).toContain("Untrusted fields: name.");
    expect(result.text).toBeUndefined();
    expect(result.note).toContain("图片");
  });
});
