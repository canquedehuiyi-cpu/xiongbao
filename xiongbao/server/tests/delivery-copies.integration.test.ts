import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { BaseEvent } from "@ag-ui/client";
import { and, eq, sql } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import postgres from "postgres";
import { withApprovalContext } from "../src/approvals/types";
import type { AuditEventInput } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import {
  createAttachmentRoutes,
  loadAttachmentForTurn,
} from "../src/channels/attachments";
import { createArtifactAccessDeps } from "../src/computer/artifact-access-store";
import {
  computerKeyText,
  createComputerSeatResolver,
} from "../src/computer/computer-key";
import { createComputerGateway } from "../src/computer/gateway";
import type { ActionPolicy } from "../src/computer/policy";
import type { PolicyStore } from "../src/computer/policy-store";
import { createComputerRoutes } from "../src/computer/routes";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  approvalRequests,
  attachments,
  channelMemberships,
  channels,
  intelligenceChannelMappings,
  tasks,
  users,
} from "../src/db/schema";
import { createDelivery } from "../src/tasks/delivery";
import {
  createDeliveryCopies,
  DELIVERY_COPY_GROUP,
  type DeliveryCopies,
  withDeliveryCopies,
} from "../src/tasks/delivery-copies";
import { deliveryTools } from "../src/tasks/delivery-tools";
import { createEvidenceGate } from "../src/tasks/evidence-gate";
import {
  createTaskProjector,
  type DeliverableRef,
} from "../src/tasks/projector";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 交付时把文件另存一份（`tasks/delivery-copies.ts`）。
 *
 * 同一个员工的所有对话共用一个工作区：给客户甲做了「报价单.txt」交付之后，在另一段对话里给客户乙写一份同名的，
 * 甲的交付卡从前打开的就是乙的报价，一声不响。这里用真实 PostgreSQL（NOBYPASSRLS 应用角色）、真实的交付工具、
 * 证据门、网关、文件路由和权限规则走一遍；只有员工的电脑是假的：一份放在内存里的文件表，能断线。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
/** 群聊的行盖着 `team`，应用角色写不进去：和别的套件一样经绕过行级权限的角色准备。 */
const bypass = process.env.TEST_DATABASE_BYPASS_URL?.trim();
const suite = randomUUID().slice(0, 8);
const owner = `dc-owner-${suite}`;
const outsider = `dc-outsider-${suite}`;
const agentId = `dc-agent-${suite}`;

/** 员工的电脑：工作区里现在有什么、连不连得上。所有对话共用这一份。 */
const disk = new Map<string, Uint8Array>();
let online = true;
/** 电脑转 PDF 的这段时间里发生的事。 */
let whileConverting: (() => void) | undefined;
/** 服务器向电脑发过的请求（路径和查询）。 */
let asked: string[] = [];
let policy: ActionPolicy = { mode: "enforce", deny: [], allow: ["true"] };
const audited: AuditEventInput[] = [];

const bytesOf = (text: string) => new TextEncoder().encode(text);
const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

const seats = createComputerSeatResolver({
  runsIsolated: async () => false,
  bot: async () => ({ ownerUserId: owner, visibility: "private" }) as never,
  canIsolate: true,
});

const gateway = createComputerGateway({
  provider: {
    name: "test",
    isolation: "per-person",
    locate: async () => {
      if (!online) throw new Error("The Bot's computer isn't running.");
      return "http://agent-computer:4100";
    },
    status: async () => ({ botId: agentId, state: "ready" }),
    stop: async () => ({ wasRunning: true }),
    reset: async () => ({ cleared: true }),
    list: async () => [],
  } as never,
  seats,
  auditStore: { insert: async (event) => void audited.push(event) },
  policy: () => policy,
  fetchImpl: (async (url: string, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(url);
    asked.push(
      `${pathname}${searchParams.has("path") ? ` ${searchParams.get("path")}` : ""}`,
    );
    if (pathname === "/files/download") {
      const bytes = disk.get(searchParams.get("path") ?? "");
      if (!bytes)
        return Response.json({ error: "No such file." }, { status: 404 });
      return new Response(bytes as Uint8Array<ArrayBuffer>, {
        headers: { "content-length": String(bytes.byteLength) },
      });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as { path?: string };
    if (pathname === "/files/stat") {
      const bytes = disk.get(body.path ?? "");
      return bytes
        ? Response.json({ kind: "file", bytes: bytes.byteLength })
        : Response.json({ error: "No such file." }, { status: 404 });
    }
    if (pathname === "/files/pdf") {
      // 「转换」只是在原文前面加个头：转出来的是哪一份看得出来。
      const bytes = disk.get(body.path ?? "");
      if (!bytes)
        return Response.json({ error: "No such file." }, { status: 404 });
      const path = ".xb-preview/0123456789abcdef-1700000000000.pdf";
      disk.set(path, bytesOf(`%PDF ${new TextDecoder().decode(bytes)}`));
      whileConverting?.();
      return Response.json({ path, cached: false });
    }
    return Response.json({ error: "unknown" }, { status: 404 });
  }) as unknown as typeof fetch,
});

const copies = createDeliveryCopies(
  database,
  async ({ tenantId, agentId: bot, path, maxBytes, signal }) =>
    gateway.readForCheck(
      await gateway.seatFor(bot, tenantId),
      { path, maxBytes },
      signal,
    ),
);
const board = withDeliveryCopies(createTaskProjector(database), copies);
const delivery = createDelivery(database);
const gate = createEvidenceGate(database, {
  fileProbe: async ({ tenantId, agentId: bot, path }) =>
    gateway.statFile(await gateway.seatFor(bot, tenantId), { path }),
});

/** 一段对话：频道、成员、线程。 */
async function conversation(label: string) {
  const channelId = `dc-ch-${label}-${randomUUID().slice(0, 8)}`;
  const threadId = `dc-th-${label}-${randomUUID().slice(0, 8)}`;
  await runAsTenant(owner, async () => {
    await database
      .insert(channels)
      .values({ id: channelId, name: label, description: "test" });
    await database
      .insert(channelMemberships)
      .values({ channelId, userId: owner });
    await database
      .insert(intelligenceChannelMappings)
      .values({ userId: owner, channelId, threadId });
  });
  return { channelId, threadId };
}

const emitted: BaseEvent[] = [];
const toolsOf = (kept: DeliveryCopies) =>
  deliveryTools({
    delivery,
    gate,
    board,
    copies: kept,
    ownerUserId: owner,
    agentId,
    emit: (_runId, event) => void emitted.push(event),
    seatOf: async () =>
      computerKeyText((await gateway.seatFor(agentId, owner)).key),
  });

async function call(
  run: { runId: string; threadId: string },
  name: string,
  args: unknown,
  kept: DeliveryCopies = copies,
): Promise<string> {
  const tool = toolsOf(kept).find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return withApprovalContext(
    {
      runId: run.runId,
      threadId: run.threadId,
      toolCallId: `tc-${randomUUID()}`,
      toolName: name,
      args: {},
      messages: [],
      state: {},
      context: [],
      forwardedProps: {},
    },
    () => runAsTenant(owner, () => tool.execute(args)),
  );
}

type Delivered = {
  taskId: string;
  agentId: string;
  deliverable: DeliverableRef;
};

/** 在一段对话里接一件活，写好文件，交付；答交付工具的回答和聊天里那张卡的内容。 */
async function deliver(
  where: { threadId: string },
  files: Record<string, Uint8Array>,
  on?: { taskId: string; runId: string },
  kept?: DeliveryCopies,
) {
  const runId = on?.runId ?? `dc-run-${randomUUID().slice(0, 8)}`;
  const run = { runId, threadId: where.threadId };
  if (!on) {
    await board.opened({
      tenantId: owner,
      title: "做一份报价单",
      executorAgentId: agentId,
      source: "chat",
      channelRef: where.threadId,
      runRef: runId,
    });
    await call(run, "accept_task", { criteria: "写清报价。" });
  }
  for (const [path, bytes] of Object.entries(files)) disk.set(path, bytes);
  const before = emitted.length;
  const answer = await call(
    run,
    "deliver_task",
    {
      items: Object.keys(files).map((ref) => ({
        kind: "workspace_file",
        ref,
        title: ref,
      })),
      checks: ["核对过内容，无法复跑：纯文字"],
    },
    kept,
  );
  const card = emitted
    .slice(before)
    .find(
      (event) => (event as { name?: string }).name === "delivery.delivered",
    ) as unknown as { value: Delivered } | undefined;
  return { runId, answer, card: card?.value };
}

/** 交付卡上一份文件的链接，和页面上画的一样：范围是这张卡，知道是哪一版就带上。 */
function linkOf(
  card: Delivered,
  path: string,
  action: "download" | "preview" | "text" = "download",
): string {
  const version = card.deliverable.keptFiles?.find(
    (file) => file.path === path,
  )?.sha256;
  return `http://xiongbao.test/${card.agentId}/files/${action}?path=${encodeURIComponent(path)}&task=${card.taskId}${version ? `&sha256=${version}` : ""}`;
}

const signedInAs =
  (id: string): MiddlewareHandler<{ Variables: AppVariables }> =>
  async (context, next) => {
    context.set("actor", { id, email: `${id}@example.test`, role: "user" });
    await next();
  };

const routesFor = (actor: string) =>
  createComputerRoutes(
    gateway,
    {} as PolicyStore,
    signedInAs(actor),
    async () => false,
    undefined,
    undefined,
    undefined,
    undefined,
    { insert: async (event) => void audited.push(event) },
    createArtifactAccessDeps(database, (botId, personId) =>
      gateway.seatFor(botId, personId),
    ),
  );

const open = (url: string, actor = owner) =>
  runAsTenant(actor, async () => routesFor(actor).request(url));

beforeAll(async () => {
  for (const id of [owner, outsider])
    await runAsTenant(id, () =>
      database.insert(users).values({ id, email: `${id}@example.test` }),
    );
  await runAsTenant(owner, async () => {
    await database.insert(agents).values({
      id: agentId,
      name: agentId,
      type: "built_in",
      configuration: {},
    } as never);
    await database.insert(agentProfiles).values({
      agentId,
      ownerUserId: owner,
      title: "t",
      roleDescription: "r",
      avatarSeed: "a",
      visibility: "private",
    } as never);
  });
});

beforeEach(() => {
  online = true;
  whileConverting = undefined;
  asked = [];
  disk.clear();
  policy = { mode: "enforce", deny: [], allow: ["true"] };
});

afterAll(async () => {
  await runAsTenant(owner, async () => {
    await database.delete(attachments).where(eq(attachments.uploadedBy, owner));
  }).catch(() => undefined);
  await database.$client.close();
});

/** 交付留底的行，连同它们挂在哪个频道上。 */
const copiesOf = (channelId: string) =>
  runAsTenant(owner, () =>
    database
      .select({
        id: attachments.id,
        name: attachments.name,
        mimeType: attachments.mimeType,
        uploadedBy: attachments.uploadedBy,
        attachedAt: attachments.attachedAt,
        uploadGroup: attachments.uploadGroup,
        bytes: attachments.bytes,
      })
      .from(attachments)
      .where(eq(attachments.channelId, channelId)),
  );

const cardRow = async (taskId: string) => {
  const [row] = await runAsTenant(owner, () =>
    database.select().from(tasks).where(eq(tasks.id, taskId)),
  );
  if (!row) throw new Error("no card");
  return row;
};

/** 交付一次并拿到聊天里的那张卡；没交上就是测试写错了。 */
async function delivered(...args: Parameters<typeof deliver>) {
  const done = await deliver(...args);
  if (!done.card) throw new Error(`not delivered: ${done.answer}`);
  return { ...done, card: done.card };
}

const text = async (response: Response | Promise<Response>) =>
  (await response).text();

describe("旧交付卡打开的是交付那一刻的文件", () => {
  test("另一段对话写了同名文件：甲的卡还是甲的报价，乙的卡是乙的", async () => {
    const first = await delivered(await conversation("甲"), {
      "报价单.txt": bytesOf("客户甲的报价：100 元\n"),
    });
    const second = await delivered(await conversation("乙"), {
      "报价单.txt": bytesOf("客户乙的报价：999 元\n"),
    });

    const theirs = await open(linkOf(first.card, "报价单.txt"));
    expect(theirs.status).toBe(200);
    expect(await theirs.text()).toBe("客户甲的报价：100 元\n");

    const shown = await open(linkOf(first.card, "报价单.txt", "text"));
    expect(shown.status).toBe(200);
    expect(((await shown.json()) as { text: string }).text).toBe(
      "客户甲的报价：100 元\n",
    );

    const other = await open(linkOf(second.card, "报价单.txt"));
    expect(await other.text()).toBe("客户乙的报价：999 元\n");
  });

  test("文件后来被改、被删，电脑也没开：下载、网页和图片预览、文字预览都还是当时那一份，不去碰电脑", async () => {
    const files = {
      "站点/说明.html": bytesOf("<p>甲的页面</p>"),
      "图.png": bytesOf("甲的图"),
      "说明.md": bytesOf("# 甲"),
    };
    const { card } = await delivered(await conversation("离线"), files);
    disk.set("站点/说明.html", bytesOf("<p>乙的页面</p>"));
    disk.delete("图.png");
    disk.delete("说明.md");
    online = false;
    asked = [];

    for (const [path, bytes] of Object.entries(files))
      expect(await text(open(linkOf(card, path)))).toBe(
        new TextDecoder().decode(bytes),
      );
    expect(await text(open(linkOf(card, "站点/说明.html", "preview")))).toBe(
      "<p>甲的页面</p>",
    );
    expect(await text(open(linkOf(card, "图.png", "preview")))).toBe("甲的图");
    const shown = await open(linkOf(card, "说明.md", "text"));
    expect(await shown.json()).toMatchObject({
      kind: "markdown",
      text: "# 甲",
    });
    expect(asked).toEqual([]);
  });

  test("响应头和直接从电脑上取同一份文件时一模一样：附件、沙箱、nosniff、类型看后缀", async () => {
    // 内容是网页，名字是图片：类型照样只看后缀。
    const files = {
      "页面.html": bytesOf("<script>alert(1)</script>"),
      "图.png": bytesOf("<html><script>alert(1)</script>"),
    };
    const { card } = await delivered(await conversation("响应头"), files);
    const headers = (response: Response) =>
      Object.fromEntries([...response.headers].sort());
    for (const path of Object.keys(files))
      for (const action of ["download", "preview"] as const) {
        const link = linkOf(card, path, action);
        const fromCopy = await open(link);
        const fromComputer = await open(link.replace(/&sha256=.*$/, ""));
        expect(link).toContain("&sha256=");
        expect(fromCopy.status).toBe(200);
        expect(headers(fromCopy)).toEqual(headers(fromComputer));
        expect(fromCopy.headers.get("x-content-type-options")).toBe("nosniff");
        expect(fromCopy.headers.get("content-disposition")).toMatch(
          action === "download" ? /^attachment;/ : /^inline;/,
        );
      }
    const page = await open(linkOf(card, "页面.html", "preview"));
    expect(page.headers.get("content-security-policy")).toMatch(
      /^sandbox allow-scripts;/,
    );
    const picture = await open(linkOf(card, "图.png", "preview"));
    expect(picture.headers.get("content-type")).toBe("image/png");
  });

  test("同一件活退回重做再交：两张卡各是各的，任务页上是最新那次；内容没变的不存第二份", async () => {
    const where = await conversation("重做");
    const first = await delivered(where, {
      "报价单.txt": bytesOf("第一版"),
      "附注.txt": bytesOf("没改过"),
    });
    const on = { taskId: first.card.taskId, runId: first.runId };
    const second = await delivered(
      where,
      { "报价单.txt": bytesOf("第二版"), "附注.txt": bytesOf("没改过") },
      on,
    );
    disk.clear();

    expect(second.card.taskId).toBe(first.card.taskId);
    expect(await text(open(linkOf(first.card, "报价单.txt")))).toBe("第一版");
    expect(await text(open(linkOf(second.card, "报价单.txt")))).toBe("第二版");
    expect(await text(open(linkOf(second.card, "附注.txt")))).toBe("没改过");
    const row = await cardRow(first.card.taskId);
    const onPage = {
      ...second.card,
      deliverable: row.deliverableRef as DeliverableRef,
    };
    expect(await text(open(linkOf(onPage, "报价单.txt")))).toBe("第二版");
    expect(
      (await copiesOf(where.channelId)).map((copy) => copy.name).sort(),
    ).toEqual(["报价单.txt", "报价单.txt", "附注.txt"].sort());
  });

  test("活后来换了人：原来那位交的卡还打得开当时那一份", async () => {
    const { card } = await delivered(await conversation("换人"), {
      "报价单.txt": bytesOf("原来那位做的"),
    });
    await runAsTenant(owner, () =>
      database
        .update(tasks)
        .set({ executorAgentId: `dc-other-${suite}` })
        .where(eq(tasks.id, card.taskId)),
    );
    disk.clear();
    expect(await text(open(linkOf(card, "报价单.txt")))).toBe("原来那位做的");
  });

  test("聊天记录里的卡只带版本，不带存在哪一行；员工拿到的回答里什么都没有", async () => {
    const { card, answer } = await delivered(await conversation("事件"), {
      "a.txt": bytesOf("a"),
    });
    expect(card.deliverable.keptFiles).toEqual([
      { path: "a.txt", sha256: sha256(bytesOf("a")) },
    ]);
    expect(answer).not.toContain("keptFiles");
    expect(answer).not.toContain(sha256(bytesOf("a")));
  });
});

describe("Office 文件的预览要电脑转成 PDF", () => {
  test("没改过就照常转；改过答 409、删了答 410，不拿现在的内容冒充；下载始终是交付时那一份", async () => {
    const { card } = await delivered(await conversation("表格"), {
      "报价.xlsx": bytesOf("甲 100"),
    });
    const preview = linkOf(card, "报价.xlsx", "preview");
    const same = await open(preview);
    expect(same.status).toBe(200);
    expect(same.headers.get("content-type")).toBe("application/pdf");
    expect(await same.text()).toBe("%PDF 甲 100");

    disk.set("报价.xlsx", bytesOf("乙 999"));
    asked = [];
    const changed = await open(preview);
    expect(changed.status).toBe(409);
    // 不是那一版就不去转：转一次要等，还会在电脑上留下一份别人的 PDF。
    expect(asked.filter((line) => line.startsWith("/files/pdf"))).toEqual([]);
    // `kept`：留过底，页面据此告诉人「点下载可以拿到交付时那一份」。
    expect(await changed.json()).toMatchObject({
      version: "changed",
      kept: true,
    });

    disk.delete("报价.xlsx");
    const gone = await open(preview);
    expect(gone.status).toBe(410);
    expect(await gone.json()).toMatchObject({ version: "missing", kept: true });

    expect(await text(open(linkOf(card, "报价.xlsx")))).toBe("甲 100");
  });

  test("转换这段时间里文件被换掉：转出来的不给", async () => {
    const { card } = await delivered(await conversation("转换中"), {
      "报价.xlsx": bytesOf("甲 100"),
    });
    whileConverting = () => disk.set("报价.xlsx", bytesOf("乙 999"));
    const response = await open(linkOf(card, "报价.xlsx", "preview"));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ version: "changed" });
  });
});

describe("没有留底时如实说，不给别的内容", () => {
  /** 卡上只有摘要：改了答 409、删了答 410，三条路由都一样。 */
  async function refusesOthers(card: Delivered, path: string, now: string) {
    for (const action of ["download", "text"] as const) {
      disk.set(path, bytesOf(now));
      const changed = await open(linkOf(card, path, action));
      expect(changed.status).toBe(409);
      expect(await changed.json()).toMatchObject({ version: "changed" });
      disk.delete(path);
      const gone = await open(linkOf(card, path, action));
      expect(gone.status).toBe(410);
      expect(await gone.json()).toMatchObject({ version: "missing" });
    }
  }

  test("一次交付的总量超了：超出的那些只记摘要", async () => {
    const where = await conversation("总量");
    const small = createDeliveryCopies(
      database,
      async ({ path }) => disk.get(path) ?? null,
      { totalBytes: 10 },
    );
    const { card } = await delivered(
      where,
      { "大.txt": bytesOf("12345678"), "多.txt": bytesOf("abcdefgh") },
      undefined,
      small,
    );
    expect((await copiesOf(where.channelId)).map((copy) => copy.name)).toEqual([
      "大.txt",
    ]);
    // 没改过的照常打得开。
    expect(await text(open(linkOf(card, "多.txt")))).toBe("abcdefgh");
    await refusesOthers(card, "多.txt", "别人的");
  });

  test("单个文件超过 16MB：不留底也不记摘要，交付照样成立", async () => {
    const where = await conversation("太大");
    const { card } = await delivered(where, {
      "大.bin": new Uint8Array(16 * 1024 * 1024 + 1),
      "小.txt": bytesOf("小"),
    });
    expect(card.deliverable.workspaceFiles).toEqual(["大.bin", "小.txt"]);
    expect(card.deliverable.keptFiles?.map((file) => file.path)).toEqual([
      "小.txt",
    ]);
    expect((await copiesOf(where.channelId)).map((copy) => copy.name)).toEqual([
      "小.txt",
    ]);
  });

  test("电脑读不出来、一直不回：到点就不等了，交付照样成立，只是没有留底", async () => {
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const read of [
        async () => {
          throw new Error("The Bot's computer isn't running.");
        },
        () => new Promise<never>(() => {}),
      ]) {
        const where = await conversation("读不到");
        const started = Date.now();
        const { card } = await delivered(
          where,
          { "a.txt": bytesOf("a"), "b.txt": bytesOf("b") },
          undefined,
          createDeliveryCopies(database, read, { budgetMs: 200 }),
        );
        expect(Date.now() - started).toBeLessThan(5_000);
        expect(card.deliverable.keptFiles).toBeUndefined();
        expect((await cardRow(card.taskId)).status).toBe("awaiting_review");
        expect(await copiesOf(where.channelId)).toEqual([]);
      }
    } finally {
      quiet.mockRestore();
    }
  });

  /** 这段时间里打进服务器日志的全部内容。 */
  const loggedBy = (quiet: { mock: { calls: unknown[][] } }) =>
    quiet.mock.calls.flat().map(String).join("\n");

  test("存的时候失败：交付照样成立，链接退回去核对现在的文件；日志里没有文件内容", async () => {
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const secret = "张三 身份证 110101199001010000 工资 88888\n";
    try {
      const where = await conversation("存不下");
      const { card } = await delivered(
        where,
        { "a.txt": bytesOf(secret) },
        undefined,
        {
          take: async (input) => {
            const taken = await copies.take(input);
            // 频道在这中间没了：外键挡下这一行。
            for (const row of taken?.rows ?? []) row.channelId = "gone";
            return taken;
          },
          store: copies.store,
        },
      );
      // 数据库的原话要写（看得出为什么没存下），语句和参数不写：参数里就有文件全文。
      const logged = loggedBy(quiet);
      expect(logged).toContain("delivery-copy-not-stored");
      expect(logged).toContain("violates");
      expect(logged).not.toContain("110101199001010000");
      expect(logged).not.toContain("params:");
      expect((await cardRow(card.taskId)).status).toBe("awaiting_review");
      expect(await copiesOf(where.channelId)).toEqual([]);
      expect(await text(open(linkOf(card, "a.txt")))).toBe(secret);
      await refusesOthers(card, "a.txt", "乙");
    } finally {
      quiet.mockRestore();
    }
  });

  test("交付前数据库出错，找不到卡或者找不到员工的电脑：日志只写数据库的原话，不带语句和参数", async () => {
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { card } = await delivered(await conversation("查不了"), {
        "a.txt": bytesOf("甲"),
      });
      const take = (taskId: string) =>
        createDeliveryCopies(database, async ({ tenantId }) => {
          await runAsTenant(tenantId, () =>
            database.execute(
              sql`select 1 / (length(${"别人的口令"}::text) * 0)`,
            ),
          );
          return null;
        }).take({
          tenantId: owner,
          card: { taskId, agentId },
          paths: ["a.txt"],
        });
      expect(await take("不是编号")).toBeUndefined();
      expect(loggedBy(quiet)).toContain("delivery-copy-failed");
      expect(loggedBy(quiet)).toContain("invalid input syntax");
      expect(await take(card.taskId)).toBeUndefined();
      expect(loggedBy(quiet)).toContain("delivery-copy-unreadable");
      expect(loggedBy(quiet)).toContain("division by zero");
      expect(loggedBy(quiet)).not.toContain("别人的口令");
      expect(loggedBy(quiet)).not.toContain("params:");
    } finally {
      quiet.mockRestore();
    }
  });

  test("这件活不在任何对话里：没有地方存，只记摘要", async () => {
    const { card } = await delivered(
      { threadId: `dc-nowhere-${randomUUID()}` },
      { "a.txt": bytesOf("甲") },
    );
    expect(card.deliverable.keptFiles).toHaveLength(1);
    expect(await text(open(linkOf(card, "a.txt")))).toBe("甲");
    await refusesOthers(card, "a.txt", "乙");
  });

  test("交接出去的活自己没有对话：存在上级那件活的对话里", async () => {
    const where = await conversation("上级");
    const parentRun = `dc-parent-${randomUUID()}`;
    await board.opened({
      tenantId: owner,
      title: "上级",
      executorAgentId: agentId,
      source: "chat",
      channelRef: where.threadId,
      runRef: parentRun,
    });
    const runId = `dc-hop-${randomUUID()}`;
    const threadId = `dc-scratch-${randomUUID()}`;
    await board.opened({
      tenantId: owner,
      title: "交接",
      executorAgentId: agentId,
      source: "handoff",
      channelRef: threadId,
      runRef: runId,
      parentRunRef: parentRun,
    });
    await call({ runId, threadId }, "accept_task", { criteria: "写清。" });
    const { card } = await delivered(
      { threadId },
      { "a.txt": bytesOf("甲") },
      { taskId: "", runId },
    );
    disk.clear();
    expect(await text(open(linkOf(card, "a.txt")))).toBe("甲");
    expect(await copiesOf(where.channelId)).toHaveLength(1);
  });
});

describe("没交成的不留", () => {
  test("被证据门挡回：什么都不存", async () => {
    const where = await conversation("挡回");
    const runId = `dc-run-${randomUUID()}`;
    await board.opened({
      tenantId: owner,
      title: "做一份报价单",
      executorAgentId: agentId,
      source: "chat",
      channelRef: where.threadId,
      runRef: runId,
    });
    const run = { runId, threadId: where.threadId };
    await call(run, "accept_task", { criteria: "写清。" });
    disk.set("有.txt", bytesOf("有"));
    const answer = await call(run, "deliver_task", {
      items: ["有.txt", "没有.txt"].map((ref) => ({
        kind: "workspace_file",
        ref,
      })),
      checks: ["看过，无法复跑：纯文字"],
    });
    expect(JSON.parse(answer).bounced).toBe(true);
    expect(await copiesOf(where.channelId)).toEqual([]);
  });

  test("读完文件、交付却没成立（卡这时被取消了）：不存", async () => {
    const where = await conversation("取消");
    const done = await deliver(where, { "a.txt": bytesOf("甲") }, undefined, {
      take: async (input) => {
        const taken = await copies.take(input);
        await runAsTenant(owner, () =>
          database
            .update(tasks)
            .set({ status: "cancelled" })
            .where(
              eq(tasks.id, "taskId" in input.card ? input.card.taskId : ""),
            ),
        );
        return taken;
      },
      store: copies.store,
    });
    expect(done.card).toBeUndefined();
    expect(await copiesOf(where.channelId)).toEqual([]);
  });

  test("读完文件，收尾的却是另一次交付：卡上没写着这一份，不存", async () => {
    const where = await conversation("别的收尾");
    const { card } = await delivered(where, { "a.txt": bytesOf("甲") });
    const before = await copiesOf(where.channelId);
    disk.set("a.txt", bytesOf("改过"));
    const taken = await copies.take({
      tenantId: owner,
      card: { taskId: card.taskId, agentId },
      paths: ["a.txt"],
    });
    expect(taken?.rows).toHaveLength(1);
    await copies.store(taken);
    expect(await copiesOf(where.channelId)).toEqual(before);
  });

  /** 一轮没调用 `deliver_task` 就结束，带着写过的文件收尾（`channels/dispatch.ts`、`channels/group.ts`）。 */
  async function closed(
    where: { threadId: string },
    before?: (taskId: string) => Promise<void>,
  ) {
    const runId = `dc-auto-${randomUUID()}`;
    const taskId = await board.opened({
      tenantId: owner,
      title: "派的活",
      executorAgentId: agentId,
      source: "chat",
      channelRef: where.threadId,
      runRef: runId,
    });
    disk.set("产物.txt", bytesOf("甲的"));
    await before?.(String(taskId));
    await board.finished({
      tenantId: owner,
      runRef: runId,
      failed: false,
      deliverableRef: {
        kind: "deliverable",
        workspaceFiles: ["产物.txt"],
      },
    });
    const [row] = await runAsTenant(owner, () =>
      database
        .select()
        .from(tasks)
        .where(and(eq(tasks.tenantId, owner), eq(tasks.runRef, runId))),
    );
    if (!row) throw new Error("no card");
    return {
      row,
      card: {
        taskId: row.id,
        agentId,
        deliverable: row.deliverableRef as DeliverableRef,
      },
    };
  }

  test("没调用交付工具、自动进等验收的卡也留底", async () => {
    const where = await conversation("自动");
    const { row, card } = await closed(where);
    expect(row.status).toBe("awaiting_review");
    disk.set("产物.txt", bytesOf("乙的"));
    expect(await text(open(linkOf(card, "产物.txt")))).toBe("甲的");
    expect(await copiesOf(where.channelId)).toHaveLength(1);
  });

  test("这一轮停在审批上、还没人批：不算交付，不存", async () => {
    const where = await conversation("等审批");
    const { row, card } = await closed(where, async (taskId) => {
      const approvalId = `dc-approval-${randomUUID()}`;
      await runAsTenant(owner, async () => {
        await database.insert(approvalRequests).values({
          id: approvalId,
          ownerUserId: owner,
          runId: "r",
          toolCallId: "t",
          actionDigest: "d",
          action: {},
        } as never);
        await database
          .update(tasks)
          .set({ pendingApprovalId: approvalId, status: "needs_action" })
          .where(eq(tasks.id, taskId));
      });
    });
    expect(row.status).toBe("needs_action");
    expect(await copiesOf(where.channelId)).toEqual([]);
    // 在这期间打开这张卡：核对过才给。
    disk.set("产物.txt", bytesOf("乙的"));
    expect((await open(linkOf(card, "产物.txt"))).status).toBe(409);
  });
});

describe("谁能打开", () => {
  test("别人拿到链接也打不开，和没有这位员工一样；附件地址上谁都取不到，也不会念给模型", async () => {
    const where = await conversation("权限");
    const { card } = await delivered(where, { "a.txt": bytesOf("甲") });
    for (const action of ["download", "text"] as const) {
      const refused = await open(linkOf(card, "a.txt", action), outsider);
      expect(refused.status).toBe(404);
      expect(await refused.json()).toEqual({ error: "There is no such Bot." });
    }
    const [copy] = await copiesOf(where.channelId);
    expect(copy).toMatchObject({
      name: "a.txt",
      mimeType: "application/octet-stream",
      uploadedBy: owner,
      uploadGroup: DELIVERY_COPY_GROUP,
    });
    // 有日期的行不会被清扫。
    expect(copy?.attachedAt).toBeInstanceOf(Date);
    for (const actor of [owner, outsider]) {
      const routes = createAttachmentRoutes(database, signedInAs(actor));
      const response = await runAsTenant(actor, async () =>
        routes.request(`http://xiongbao.test/${copy?.id}`),
      );
      expect(response.status).toBe(404);
      expect(
        await runAsTenant(actor, () =>
          loadAttachmentForTurn(
            database,
            { actorId: actor, threadId: where.threadId },
            copy?.id ?? "",
          ),
        ),
      ).toBeNull();
    }
  });

  test("链接里换成本人的另一位员工、或者又带上对话范围：不从留底里给，和没有这位员工一样", async () => {
    const other = `dc-agent2-${suite}`;
    await runAsTenant(owner, async () => {
      await database.insert(agents).values({
        id: other,
        name: other,
        type: "built_in",
        configuration: {},
      } as never);
      await database.insert(agentProfiles).values({
        agentId: other,
        ownerUserId: owner,
        title: "t",
        roleDescription: "r",
        avatarSeed: "a",
        visibility: "private",
      } as never);
    });
    const { card } = await delivered(await conversation("换个员工"), {
      "a.txt": bytesOf("甲"),
    });
    const link = linkOf(card, "a.txt");
    expect((await open(link)).status).toBe(200);
    for (const url of [
      linkOf({ ...card, agentId: other }, "a.txt"),
      `${link}&channel=c&run=r`,
      `${link}&channel=c`,
      `${link}&run=r`,
    ]) {
      const refused = await open(url);
      expect(refused.status).toBe(404);
      expect(await refused.json()).toEqual({ error: "There is no such Bot." });
    }
  });

  test.skipIf(!bypass)(
    "群聊里交的：存在这个群名下，派活的人打得开，同群的别人打不开",
    async () => {
      const url = new URL(bypass ?? "");
      url.pathname = new URL(testDatabaseUrl()).pathname;
      const fixtures = postgres(url.href, { max: 1, onnotice: () => {} });
      const group = `dc-group-${randomUUID().slice(0, 8)}`;
      const threadId = `dc-group-th-${randomUUID().slice(0, 8)}`;
      try {
        await fixtures`insert into channels (id, name, description, tenant_id) values (${group}, '群', 'test', 'team')`;
        for (const person of [owner, outsider])
          await fixtures`insert into channel_memberships (channel_id, user_id, tenant_id) values (${group}, ${person}, 'team')`;
        await fixtures`insert into group_bot_threads (owner_user_id, tenant_id, channel_id, agent_id, thread_id) values (${owner}, 'team', ${group}, ${agentId}, ${threadId})`;
      } finally {
        await fixtures.end();
      }
      const { card } = await delivered(
        { threadId },
        { "a.txt": bytesOf("甲") },
      );
      disk.clear();
      expect(await copiesOf(group)).toHaveLength(1);
      expect(await text(open(linkOf(card, "a.txt")))).toBe("甲");
      expect((await open(linkOf(card, "a.txt"), outsider)).status).toBe(404);
      const seen = await runAsTenant(outsider, () =>
        database
          .select({ id: attachments.id })
          .from(attachments)
          .where(eq(attachments.channelId, group)),
      );
      expect(seen).toEqual([]);
    },
  );

  test("管理员写了不准下载的规则：留底一样不给，并且记下来", async () => {
    const { card } = await delivered(await conversation("规则"), {
      "机密.txt": bytesOf("甲"),
    });
    policy = {
      mode: "enforce",
      deny: ['tool.name == "computer_download_file"'],
      allow: ["true"],
    };
    audited.length = 0;
    for (const action of ["download", "text"] as const)
      expect((await open(linkOf(card, "机密.txt", action))).status).toBe(403);
    expect(audited.map((row) => row.eventType)).toEqual([
      "computer.action_refused",
      "computer.action_refused",
    ]);
  });

  test("打开留底和打开电脑上的文件记同样的审计", async () => {
    const { card } = await delivered(await conversation("审计"), {
      "a.txt": bytesOf("甲"),
    });
    const rows = async (url: string) => {
      audited.length = 0;
      await text(open(url));
      // 整行都比（只除了每次操作自己的编号）：留底的字节、摘要都不进审计。
      return audited.map(({ eventType, payload }) => ({
        eventType,
        payload: { ...payload, attempt: undefined },
      }));
    };
    const link = linkOf(card, "a.txt");
    const fromCopy = await rows(link);
    expect(fromCopy.map((row) => row.eventType)).toEqual([
      "computer.action_allowed",
      "artifact.downloaded",
    ]);
    expect(fromCopy).toEqual(await rows(link.replace(/&sha256=.*$/, "")));
  });

  test("员工删掉以后打不开，和以前一样", async () => {
    const { card } = await delivered(await conversation("员工没了"), {
      "a.txt": bytesOf("甲"),
    });
    const set = (deletedAt: Date | null) =>
      runAsTenant(owner, () =>
        database
          .update(agentProfiles)
          .set({ deletedAt })
          .where(eq(agentProfiles.agentId, agentId)),
      );
    await set(new Date());
    try {
      expect((await open(linkOf(card, "a.txt"))).status).toBe(404);
    } finally {
      await set(null);
    }
  });

  test("版本对不上这张卡交过的任何一份：不从留底里给", async () => {
    const { card } = await delivered(await conversation("别的版本"), {
      "a.txt": bytesOf("甲"),
      "b.txt": bytesOf("乙"),
    });
    const wrong = linkOf(card, "a.txt").replace(
      /sha256=.*$/,
      `sha256=${sha256(bytesOf("乙"))}`,
    );
    expect((await open(wrong)).status).toBe(409);
  });
});

/*
 * 上面的交付工具和看板是这个文件自己拼的。真服务在 index.ts 里接：漏掉任何一处，留底整个失效，而交付照样成立、
 * 旧卡照样打得开（打开的是现在的文件），别处看不出来。
 */
test("index.ts 把留底接进了交付工具，也接进了派活和群聊收尾用的看板", () => {
  const source = readFileSync(
    new URL("../src/index.ts", import.meta.url),
    "utf8",
  );
  /** `call` 这次调用里（从它往后的第一处）`field` 填的是什么。 */
  const given = (call: string, field: string) => {
    const from = source.indexOf(call);
    expect(from).toBeGreaterThan(-1);
    return new RegExp(`\\n\\s+${field}: ([^\\n]+),\\n`).exec(
      source.slice(from),
    )?.[1];
  };
  expect(source).toMatch(
    /const deliveryCopies = computerGateway\s+\? createDeliveryCopies\(/,
  );
  expect(given("...deliveryTools({", "copies")).toBe("deliveryCopies");
  expect(source).toMatch(
    /const closingBoard = deliveryCopies\s+\? withDeliveryCopies\(taskProjector, deliveryCopies\)/,
  );
  expect(given("createGroupConversations({", "board")).toBe("closingBoard");
  expect(given("createChannelDispatch({", "board")).toBe("closingBoard");
});
