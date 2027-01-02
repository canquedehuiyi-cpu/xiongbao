/**
 * 整账号停用以前就排着队、等本人处理的活（#169）：恢复以后作废，不自动补做，不再扣一次；历史和原因留着，由本人重新
 * 提。没停用的人、只断开熊宝账号的老用户不受影响。只给组合验证分支用，不合并。
 *
 *   bun scripts/ci/queued-rehearsal.ts <旧版> <新版> <证据目录>
 *
 * 只起新版；旧版那一格照填，两个脚本的跑法才一样。要让活停在「排着队」这一步，平时得碰上别的活正占着；这里在库里加一个
 * 触发器，把这几个人新排的活推到明天，放开时再改回现在。活本身都是从真的接口派的。
 */
import { randomUUID } from "node:crypto";
import {
  type Account,
  bind,
  boot,
  browser,
  byAccount,
  byEmail,
  hex,
  host,
  type Json,
  must,
  newAccount,
  notice,
  type Person,
  perform,
  platform,
  SITE,
  same,
  say,
  settings,
  signUp,
  until,
  who,
} from "./combo-lib";

const address = (name: string) => `${name}@example.test`;
const directoryKey = hex();

// ---- 让新排的活停在队里 -------------------------------------------------------------------------------

const holdSetUp = () =>
  host.sql(`CREATE TABLE rehearsal_hold (tenant_id text PRIMARY KEY);
CREATE FUNCTION rehearsal_hold() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.rehearsal_hold h WHERE h.tenant_id = NEW.tenant_id) THEN
    NEW.run_at := now() + interval '1 day';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION rehearsal_hold() FROM PUBLIC;
CREATE TRIGGER rehearsal_hold BEFORE INSERT ON work_items FOR EACH ROW EXECUTE FUNCTION rehearsal_hold();`);
const holdFor = (ids: string[]) =>
  platform(
    `INSERT INTO rehearsal_hold VALUES ${ids.map((id) => `('${id}')`)} ON CONFLICT DO NOTHING;`,
  );
/** 放开：推到明天的都改回现在，和平时轮到它们一样叫醒领活的。 */
const letGo = (ids: string[]) => {
  const theirs = `(${ids.map((id) => `'${id}'`)})`;
  platform(`DELETE FROM rehearsal_hold WHERE tenant_id IN ${theirs};
UPDATE work_items SET run_at = now() WHERE tenant_id IN ${theirs} AND finished_at IS NULL AND run_at > now() + interval '12 hours';
SELECT pg_notify('xiongbao_work_offered', kind) FROM (SELECT DISTINCT kind FROM work_items WHERE tenant_id IN ${theirs}) kinds;`);
};

// ---- 一个人手里的各样活 ----------------------------------------------------------------------------------

type Pile = {
  label: string;
  person: Person;
  agentId: string;
  channelId: string;
  groupId: string;
  routine: string;
  automation: string;
  goal: string;
  flowId: string;
  flowRun: string;
  phoneTask?: string;
  /** 停用以前用掉的：本月任务数、问过几次模型。 */
  spent: string;
};
let minutes = 9;
/** 让这几个人的定时任务和自动任务到点。同一分钟只算一次，每回错开。 */
const allDue = (piles: Pile[], ago = "") => {
  minutes = minutes === 1 ? 8 : minutes - 1;
  const since = ago || `${minutes} minutes`;
  platform(`UPDATE routines SET next_run_at = now() - interval '${since}' WHERE id IN (${piles.map((p) => `'${p.routine}'`)});
UPDATE automation_triggers SET next_run_at = now() - interval '${since}' WHERE automation_id IN (${piles.map((p) => `'${p.automation}'`)});`);
};
const queued = ({ person }: Pile) =>
  platform(
    `SELECT coalesce(string_agg(kind, ',' ORDER BY kind), '') FROM work_items WHERE tenant_id = '${person.id}' AND finished_at IS NULL AND kind IN ('automation.fire', 'channel.dispatch', 'group.turn', 'phone.task', 'responsibility.run', 'routine.fire');`,
  );
const spent = ({ person }: { person: Person }) =>
  platform(
    `SELECT (SELECT count(*) FROM tasks WHERE tenant_id = '${person.id}'), (SELECT count(*) FROM model_usage WHERE tenant_id = '${person.id}');`,
  );

async function phone(
  account: Account,
  name: string,
  args: Record<string, unknown> = {},
) {
  const response = await fetch(`${SITE}/api/phone/mcp`, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: {
      authorization: `Bearer ${settings.PHONE_MCP_KEY}`,
      "x-xiongbao-user-id": account.id,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const json: Json = await response.json().catch(() => ({}));
  const said = json.result?.content?.[0]?.text;
  return { http: response.status, ...(said ? JSON.parse(said) : json) };
}

/** 排之前先安排好：定时任务、自动任务、长期目标、群，和一份停下来问人的流程。 */
async function arrange(label: string, person: Person): Promise<Pile> {
  const { open, id } = person;
  const agentId = `avatar-${id}`;
  // 各用各的对话。同一个对话里两件没人看着的活同时开工，后开的会把先开的顶掉，主线上就是这样，和停用没有关系。
  const talk = async () =>
    must(await open("/api/channels", { agentIds: [agentId] }), "开对话", 201)
      .channel.id as string;
  const channelId = await talk();
  const second = must(
    await open("/api/agents", {
      name: "小二",
      title: "助理",
      roleDescription: "帮忙。",
      visibility: "private",
    }),
    "招员工",
    201,
  );
  const groupId = must(
    await open("/api/groups", {
      agentIds: [agentId, second.agent?.id ?? second.id],
    }),
    "建群",
    201,
  ).channel.id;
  const routine = must(
    await open("/api/routines", {
      agentId,
      channelId: await talk(),
      instruction: "写日报",
      cron: "0 0 1 1 *",
    }),
    "建例行任务",
    201,
  ).routine.id;
  const automation = must(
    await open("/api/automations", {
      name: "自动任务",
      target: { kind: "waker", agentId, instruction: "写周报" },
    }),
    "建自动任务",
    201,
  ).automation.id;
  must(
    await open(`/api/automations/${automation}/triggers`, {
      kind: "schedule",
      cron: "0 0 1 1 *",
      timezone: "Asia/Shanghai",
    }),
    "加触发条件",
    201,
  );
  const goal = must(
    await open("/api/responsibilities", {
      agentId,
      channelId: await talk(),
      title: "长期目标",
      instruction: "盯着",
      successCriteria: "一直盯着",
      recurring: true,
    }),
    "建长期目标",
    201,
  ).responsibility.id;
  const flow = must(
    await open("/api/wakerflows", { idea: "起草后先问我" }),
    "建流程",
    201,
  ).flow;
  const step = (id: string, input: string, output: string) => ({
    id,
    agentId,
    instruction: "写",
    inputKeys: [input],
    outputKey: output,
  });
  const saved = must(
    await open(
      `/api/wakerflows/${flow.id}`,
      {
        revision: flow.revision,
        plan: {
          name: "流程",
          description: "起草、确认、定稿",
          members: [{ agentId, role: "撰稿人" }],
          inputs: [{ key: "topic", label: "选题", required: true }],
          steps: [
            step("draft", "topic", "draft"),
            {
              id: "ask",
              kind: "confirm",
              question: "用什么标题？",
              inputKeys: ["draft"],
              outputKey: "title",
            },
            step("publish", "title", "final"),
          ],
        },
      },
      "PUT",
    ),
    "存流程",
    200,
  );
  const started = must(
    await open(`/api/wakerflows/${flow.id}/runs`, {
      requestId: randomUUID(),
      revision: saved.flow.revision,
      inputs: { topic: "甲" },
    }),
    "跑流程",
    200,
  );
  return {
    label,
    person,
    agentId,
    channelId,
    groupId,
    routine,
    automation,
    goal,
    flowId: flow.id,
    flowRun: started.request.runId,
    spent: "",
  };
}
const flowState = ({ flowRun }: Pile) =>
  platform(`SELECT status FROM group_task_runs WHERE id = '${flowRun}';`);

/** 各样都派一件，排着队没轮到。 */
async function queueUp(piles: Pile[], phones: Map<Pile, Account>) {
  for (const pile of piles)
    await until(
      `${pile.label}的流程停下来问人`,
      90,
      async () => flowState(pile),
      (status) => status === "awaiting_action",
    );
  holdFor(piles.map(({ person }) => person.id));
  for (const { person, channelId, groupId, goal, agentId } of piles) {
    must(
      await person.open(`/api/channels/${channelId}/dispatch`, {
        id: randomUUID(),
        agentId,
        text: "写一份简报",
      }),
      "在对话里派活",
      202,
    );
    must(
      await person.open(`/api/groups/${groupId}`, {
        id: randomUUID(),
        text: "说说进展",
      }),
      "在群里说话",
      202,
    );
    must(
      await person.open(`/api/responsibilities/${goal}/run`, {}),
      "长期目标现在跑一次",
      202,
    );
  }
  for (const [pile, account] of phones) {
    const made = await phone(account, "createTask", {
      requestId: randomUUID(),
      kind: "document",
      request: "写一句话",
    });
    pile.phoneTask = made.taskId;
  }
  allDue(piles);
  host.clock();
  const want = (pile: Pile) =>
    [
      "automation.fire",
      "channel.dispatch",
      "group.turn",
      ...(phones.has(pile) ? ["phone.task"] : []),
      "responsibility.run",
      "routine.fire",
    ].join(",");
  await until(
    "都排上了",
    60,
    async () => piles.every((pile) => queued(pile) === want(pile)),
    (all) => all,
  ).catch(() => {});
  same(
    "停用以前，各样都有一件排着队",
    Object.fromEntries(piles.map((pile) => [pile.label, queued(pile)])),
    Object.fromEntries(piles.map((pile) => [pile.label, want(pile)])),
  );
  for (const pile of piles) pile.spent = spent(pile);
}

/** 停用以前排着的，各做成了几次。 */
const done = (pile: Pile) => {
  const [routine, automation, goal, talk, group, task] = platform(`SELECT
 (SELECT count(*) FROM routine_runs WHERE routine_id = '${pile.routine}' AND status = 'succeeded'),
 (SELECT count(*) FROM automation_firings WHERE automation_id = '${pile.automation}' AND status = 'succeeded'),
 (SELECT count(*) FROM responsibility_runs WHERE responsibility_id = '${pile.goal}' AND status = 'succeeded'),
 (SELECT count(*) FROM tasks WHERE tenant_id = '${pile.person.id}' AND channel_ref = '${pile.channelId}' AND source = 'chat' AND status IN ('awaiting_review', 'done')),
 (SELECT count(DISTINCT agent_id) FROM group_messages WHERE channel_id = '${pile.groupId}' AND agent_id IS NOT NULL AND status = 'completed'),
 (SELECT count(*) FROM phone_tasks WHERE tenant_id = '${pile.person.id}' AND status = 'succeeded');`).split(
    "|",
  );
  return {
    定时任务: routine,
    自动任务: automation,
    长期目标: goal,
    对话: talk,
    群聊: group,
    ...(pile.phoneTask ? { 手机任务: task } : {}),
  };
};
const none = (pile: Pile) => ({
  定时任务: "0",
  自动任务: "0",
  长期目标: "0",
  对话: "0",
  群聊: "0",
  ...(pile.phoneTask ? { 手机任务: "0" } : {}),
});
/** 群里有两位员工，各答一次。 */
const once = (pile: Pile) => ({
  ...Object.fromEntries(Object.keys(none(pile)).map((name) => [name, "1"])),
  群聊: "2",
});

/** 群里那一次没做的，有没有一句话说明；不管是谁写的、记成什么状态。 */
const groupSaysWhy = ({ groupId }: Pile) =>
  Number(
    platform(
      `SELECT count(*) FROM group_messages WHERE channel_id = '${groupId}' AND text <> '说说进展' AND text ~ '停用|停在|作废|没有做|重新';`,
    ),
  ) > 0;

/** 回答停着的那一步，看它接不接着做。 */
async function answer({ person, flowId, ...pile }: Pile, open = person.open) {
  const at = `/api/wakerflows/${flowId}/runs/${pile.flowRun}/confirmations`;
  const [asked] = (await open(at)).json?.confirmations ?? [];
  if (!asked) return "没有要回答的";
  const said = await open(`${at}/${asked.id}/answer`, {
    requestId: randomUUID(),
    answer: "就用这个标题",
  });
  if (said.status !== 200) return `答不了（${said.status}）`;
  return until(
    "回答以后有结果",
    60,
    async () => flowState({ person, flowId, ...pile } as Pile),
    (status) => !["awaiting_action", "running", "queued"].includes(status),
  ).catch(() => "没有结果");
}

// ---- 几条停用的路 ----------------------------------------------------------------------------------------

async function directory(method: string, path: string, body?: unknown) {
  const response = await fetch(`${SITE}/api/auth/scim/v2${path}`, {
    method,
    signal: AbortSignal.timeout(30_000),
    headers: {
      authorization: `Bearer ${directoryKey}`,
      "content-type": "application/scim+json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json: Json = await response.json().catch(() => null);
  return { status: response.status, json };
}
/** 目录里建一个人，借给他一个密码。 */
async function fromDirectory(name: string, lender: Person) {
  const made = await directory("POST", "/Users", {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
    userName: address(name),
    externalId: name,
    name: { givenName: name, familyName: "目录" },
    emails: [{ value: address(name), primary: true, type: "work" }],
    active: true,
  });
  if (made.status !== 201)
    throw new Error(`目录建人：${made.status} ${JSON.stringify(made.json)}`);
  const id = platform(`SELECT id FROM users WHERE email = '${address(name)}';`);
  platform(
    `INSERT INTO accounts (id, account_id, provider_id, user_id, password, issuer)
     SELECT '${randomUUID()}', '${id}', 'credential', '${id}', password, issuer FROM accounts WHERE user_id = '${lender.id}' AND provider_id = 'credential';`,
  );
  const person: Person = { email: address(name), id, open: browser() };
  await byEmail(person);
  await person.open("/api/me/onboarding", { completed: true });
  return { person, scim: made.json.id as string };
}

async function rehearse() {
  say("# 一、六个人，各样活都派一件，排着队没轮到");
  settings.SIGNUP_MODE = "open";
  settings.SCIM_BEARER_TOKEN = directoryKey;
  await boot("新");
  holdSetUp();
  const boss = await signUp("admin");
  host.grantAdmin(boss.email);
  await byEmail(boss);
  const suspend = async (id: string) =>
    (await boss.open(`/api/platform/tenants/${id}/suspend`, {})).status;
  const restore = async (id: string) =>
    (await boss.open(`/api/platform/tenants/${id}/restore`, {})).status;
  const access = async (id: string, revoked: boolean) =>
    (await boss.open(`/api/admin/people/${id}/access`, { revoked })).status;

  const brief = await arrange("停一下马上恢复", await signUp("brief"));
  const restarted = await arrange("停用期间重启过", await signUp("restarted"));
  const { person: fromCompany, scim } = await fromDirectory("company", boss);
  const raced = await arrange("恢复的同时在领活", fromCompany);
  const active = async (value: boolean) =>
    (
      await directory("PATCH", `/Users/${scim}`, {
        schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
        Operations: [{ op: "replace", path: "active", value }],
      })
    ).status;
  const solo = newAccount("solo");
  const soloOpen = await byAccount(solo);
  await soloOpen("/api/me/onboarding", { completed: true });
  const soloPerson: Person = {
    email: (await soloOpen("/api/me")).json.user.email,
    id: (await who(soloOpen)) as string,
    open: soloOpen,
  };
  const both = await arrange("两边都停过", soloPerson);
  const bystander = await arrange("没停用的人", await signUp("bystander"));
  const old = await signUp("old");
  const oldAccount = newAccount("old");
  await bind(old, oldAccount);
  await byEmail(old);
  const byMail = await arrange("只断开熊宝账号的老用户", old);

  const stopped = [brief, restarted, raced, both];
  const all = [...stopped, bystander, byMail];
  await queueUp(all, new Map([[both, solo]]));

  say("# 二、停用，再恢复");
  same(
    "运营后台停用，马上恢复",
    [await suspend(brief.person.id), await restore(brief.person.id)],
    [200, 200],
  );
  same("成员页移除", await access(restarted.person.id, true), 200);
  // 停着的时候又到了一次点，没人催。
  allDue([restarted]);
  solo.disabled = true;
  same("熊宝账号停用", await notice(solo), "closed");
  same("运营后台又停他", await suspend(both.person.id), 200);
  same("公司目录停用", await active(false), 200);
  oldAccount.disabled = true;
  same(
    "老用户的熊宝账号停用，只断开这条登录",
    await notice(oldAccount),
    "closed",
  );
  await boot("新");
  await byEmail(boss);
  same("重启以后，成员页恢复", await access(restarted.person.id, false), 200);
  solo.disabled = false;
  await notice(solo);
  same(
    "熊宝账号启用，运营后台还停着他，进不来",
    await who(await byAccount(solo)),
    undefined,
  );
  same("运营后台也恢复", await restore(both.person.id), 200);
  // 恢复的同一刻，几个进程都在领他的活。
  const back = active(true);
  letGo([raced.person.id]);
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      await Bun.sleep(1);
      host.clock();
    }),
  );
  same("公司目录启用的同时，他排着的都放开了", await back, 200);
  await boot("新");

  say("# 三、都放开，轮到以前排着的");
  letGo(all.map(({ person }) => person.id));
  host.clock();
  await until(
    "没停用的人排着的都做完",
    180,
    async () => done(bystander),
    (got) => JSON.stringify(got) === JSON.stringify(once(bystander)),
  ).catch(() => {});
  host.clock();
  // 自动任务半分钟看一次，手机任务一分钟巡查一次：不该跑的，等它们都看过才算没跑。
  await Bun.sleep(75_000);
  same("没停用的人，排着的各做了一次", done(bystander), once(bystander));
  // 对话和群聊排着的时候没有记是用哪种登录排的，说不清的停在原处；记着来源的照做。
  same(
    "只断开熊宝账号的老用户：邮箱安排的定时任务、自动任务、长期目标各做了一次，对话和群聊停在原处",
    done(byMail),
    { ...once(byMail), 对话: "0", 群聊: "0" },
  );
  same("老用户的群里写明停在哪里", groupSaysWhy(byMail), true);
  for (const pile of stopped) {
    same(
      `${pile.label}：恢复以后，以前排着的一件都没做`,
      done(pile),
      none(pile),
    );
    same(
      `${pile.label}：没有再扣任务数，也没有问模型`,
      spent(pile),
      pile.spent,
    );
    same(`${pile.label}：没有还在排着的`, queued(pile), "");
  }

  say("# 四、停下来问人的");
  await byEmail(boss);
  for (const pile of [brief, restarted, raced]) await byEmail(pile.person);
  both.person.open = await byAccount(solo);
  await byEmail(old);
  for (const pile of stopped) {
    same(
      `${pile.label}：停用以前停下来问的，不再等回答，也不会接着做`,
      [flowState(pile) === "awaiting_action", (await answer(pile)) === "done"],
      [false, false],
    );
  }
  same("没停用的人，回答以后接着做完", await answer(bystander), "done");
  same(
    "只断开熊宝账号的老用户，回答以后接着做完",
    await answer(byMail),
    "done",
  );

  say("# 五、历史和原因");
  for (const pile of stopped) {
    const { open } = pile.person;
    const runs: Json[] =
      (await open(`/api/routines/${pile.routine}/runs`)).json?.runs ?? [];
    const firings: Json[] =
      (await open(`/api/automations/${pile.automation}/firings`)).json
        ?.firings ?? [];
    const goals: Json = (await open(`/api/responsibilities/${pile.goal}/runs`))
      .json;
    const cards: Json[] = (await open("/api/tasks")).json?.tasks ?? [];
    say(
      `记录 - ${pile.label}：${JSON.stringify({
        定时任务: runs.map(({ status, error }) => [status, error]),
        自动任务: firings.map(({ status, error }) => [status, error]),
        长期目标: (goals?.runs ?? []).map(({ status, error }: Json) => [
          status,
          error,
        ]),
        任务卡: cards.map(({ status, title }) => [status, title]),
        流程: flowState(pile),
        手机任务: pile.phoneTask
          ? platform(
              `SELECT status, coalesce(error_code, '') FROM phone_tasks WHERE id = '${pile.phoneTask}';`,
            )
          : undefined,
      })}`,
    );
    same(
      `${pile.label}：定时任务、自动任务、长期目标都看得到那一次和原因`,
      [runs, firings, goals?.runs ?? []].map((each: Json[]) =>
        each.some(({ status, error }) => status !== "succeeded" && !!error),
      ),
      [true, true, true],
    );
  }

  for (const pile of stopped)
    same(`${pile.label}：群里写明停在哪里`, groupSaysWhy(pile), true);

  say("# 六、本人重新提");
  for (const pile of stopped) {
    const { open } = pile.person;
    const was = spent(pile).split("|").map(Number);
    say(
      `记录 - ${pile.label}：恢复以后，定时任务开着没有 ${platform(`SELECT enabled FROM routines WHERE id = '${pile.routine}';`)}，自动任务 ${platform(`SELECT enabled FROM automations WHERE id = '${pile.automation}';`)}，长期目标 ${platform(`SELECT status FROM responsibilities WHERE id = '${pile.goal}';`)}`,
    );
    must(
      await open(
        `/api/routines/${pile.routine}/enabled`,
        { enabled: true },
        "PUT",
      ),
      "打开定时任务",
      200,
    );
    const asked = await open(`/api/routines/${pile.routine}/run`, {});
    await until(
      "重新提的做完",
      60,
      async () => done(pile).定时任务,
      (times) => times === "1",
    ).catch(() => {});
    const now = spent(pile).split("|").map(Number);
    same(
      `${pile.label}：重新提的做一次，只扣一次`,
      [asked.status, done(pile).定时任务, (now[0] ?? 0) - (was[0] ?? 0)],
      [202, "1", 1],
    );
  }
  // 恢复以后才到的点。恢复以前到的点算停用期间错过的，不补跑。
  allDue(stopped, "2 seconds");
  host.clock();
  await until(
    "以后的排期照常",
    90,
    async () => stopped.map((pile) => done(pile).定时任务),
    (got) => got.every((times) => times === "2"),
  ).catch(() => {});
  same(
    "本人打开以后，以后的排期照常跑",
    stopped.map((pile) => done(pile).定时任务),
    stopped.map(() => "2"),
  );
}

await perform(rehearse);
