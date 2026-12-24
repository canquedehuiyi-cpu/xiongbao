import {
  mutationOptions,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { channelKeys } from "@/lib/channels/queries";
import { client, tryClient } from "@/lib/client";
import type { PortraitPreset } from "@/lib/portraits/queries";
import type {
  AcpHarness,
  AcpRuleKey,
  AcpRuleValue,
} from "../../../../shared/acp";
import type { Persona } from "../../../../shared/persona";

export type AgentVisibility = "public" | "private";

/**
 * A coworker as the browser sees it.
 *
 * `canManage` and `systemOwned` are server-decided authorization facts; components render from the
 * returned flags rather than recomputing ownership rules.
 */
export type AgentProfile = {
  id: string;
  name: string;
  title: string;
  roleDescription: string;
  avatarSeed: string;
  visibility: AgentVisibility;
  /** Where this coworker runs. Null for the Bot in the box. */
  endpoint: string | null;
  /**
   * Whether it runs on this deployment's own Bot.
   *
   * Creating a coworker with no endpoint stores the deployment's managed address, so `endpoint`
   * alone cannot tell "built-in" from "hosted by a person" — and the difference decides whether the
   * Connection screen asks for a callback token. A built-in coworker calls tools back with the
   * deployment's own credential and needs no setup at all.
   */
  builtIn: boolean;
  /**
   * Whether it runs inside XiongBao on XiongBao's own model. Only such a Bot gets the composer's model
   * picker; a Bot on its own framework picks its own model. Absent reads as no.
   */
  runsOnXiongBaoModel?: boolean;
  /**
   * Whether XiongBao gives it a key for its tools on every run, because XiongBao runs it: the harness
   * picked in setup, or the Bot in the box. It needs no key of its own. Absent reads as no.
   */
  keyFromXiongBao?: boolean;
  /** Whether a key is set for it. Never the key itself. */
  hasAuth: boolean;
  /**
   * Which entry of this person's model library the coworker answers on.
   *
   * Null is the deployment's own model. Only a coworker that runs here can be bound; a remote one
   * chooses its model on the server it runs on.
   */
  modelRef: string | null;
  /**
   * Which platform experience model it answers on instead (stories H1, K1). Never set together with
   * `modelRef`; null or absent means it is not on the pool. Optional because a profile drawn before
   * the pool existed does not carry it, and absent reads the same as null.
   */
  platformModelRef?: string | null;
  /**
   * Which of the deployment's own models its settings picked, by name. Never set together with the two
   * above; null or absent is the deployment's default. Optional for a server that predates it.
   */
  deploymentModel?: string | null;
  /**
   * Who this coworker is, as its owner wrote it (ticket 014).
   *
   * Null means nothing was ever written. It is not the same as three empty boxes: only the first
   * sends no persona section to the model at all.
   */
  persona: Persona | null;
  /**
   * Whether this coworker holds a credential for calling tools back.
   *
   * A boolean, because the token is readable exactly once: in the response that issued it. The
   * surface needs this only to decide between offering "generate" and "rotate".
   */
  hasCallbackToken: boolean;
  hidden: boolean;
  /** Whether the signed-in person pinned it to the top of their agents list. Nobody else's. */
  pinned: boolean;
  /** A Team Bot an administrator assigned to this person; the sidebar always lists it. */
  assignedToMe?: boolean;
  systemOwned: boolean;
  canManage: boolean;
  /**
   * Whether the signed-in person created this coworker.
   *
   * Separate from `canManage`, which is also true for administrators on everybody's coworkers. Split
   * a roster on `canManage` and an administrator's "mine" fills up with other people's work.
   */
  mine: boolean;
  /**
   * Whether its owner gave it a computer of its own, rather than letting it share theirs.
   *
   * What was asked for. Whether it is happening is `isolationActive`: an administrator can withdraw
   * "Isolated Bots" from the owner, and the Bot then runs on a shared computer with this still true,
   * so that giving the switch back restores it.
   */
  isolated: boolean;
  /**
   * The agent this coworker was summoned from, or null for one made by hand. Optional on the type
   * only so the many hand-written profiles in tests still check; the server always sends both, and
   * absent reads as null.
   */
  summonedFrom?: string | null;
  /** The preset portrait it uses, or null for none. Optional for the same reason. */
  presetPortrait?: PortraitPreset | null;
  /**
   * Its department (聊天工作台 Task 6), what the address book groups by; null for none (未分组). A
   * summoned copy that never had one written reads its preset's; one its owner cleared reads null.
   * Optional for the same reason.
   */
  department?: string | null;
  /**
   * When it was made, as ISO text; for a summoned copy, when it was summoned. The 员工名片's 入职第 N 天
   * (聊天工作台 Task 7) counts from it. Absent where the server sends none, and then not shown.
   */
  createdAt?: string;
  /**
   * For the person asking: `preset` a shared package coworker, `avatar` their own 分身, null any other.
   * Optional on the type for the same reason; absent reads as null.
   */
  summonKind?: "preset" | "avatar" | null;
  /** Whether it is already on their roster (a preset they hold a copy of, a 分身 they talk to, any other coworker). */
  summoned?: boolean;
  /** Whether its next run gets that computer of its own. Decided by the server from the owner's switch. */
  isolationActive: boolean;
  /**
   * Why an isolated Bot is running on a shared computer instead, or null. `admin`: the owner no
   * longer holds "Isolated Bots". `deployment`: this XiongBao cannot make a second computer.
   */
  isolationOffReason: "admin" | "deployment" | null;
  /**
   * What the starter Bot is told, kept apart from `roleDescription`, which says what it does and is
   * what the conversation header shows. Only the starter has these. Every other Bot's instructions
   * are its role description, and its profile leaves this out.
   */
  instructions?: string | null;
  /**
   * What runs it, by the name a person reads ("LangChain", "XiongBao"). Absent when
   * XiongBao doesn't know, such as an agent connected by address with no framework named.
   */
  framework?: string;
  /**
   * 外部员工（`device_acp`）在哪台电脑上、是哪个智能体、在哪个工作文件夹、五项规则，都只是引用（外部员工
   * 规格第 1 节）。别的员工没有这一项。招聘人读到全部；别人（能读到它的只有管理员）只读到是哪一家
   * （{@link ExternalHarness}），够画标记，读不到电脑、文件夹和规则。要全部的用 `hiredRun`。
   */
  external?: ExternalRun | ExternalHarness;
};

/** 非招聘人读到的外部员工：只有是哪一家。 */
export type ExternalHarness = { harness: AcpHarness };

/** {@link AgentProfile.external}：外部员工怎么跑。 */
export type ExternalRun = {
  harness: AcpHarness;
  /** 在哪台电脑上（`RegisteredDevice.deviceId`）。 */
  deviceId: string;
  /** 工作文件夹（电脑上报的 `fld_…` 引用）。 */
  workdirRef: string;
  /** 只有 `custom`：电脑上登记的本机智能体（`app_…` 引用）。 */
  appRef?: string;
  rules: Record<AcpRuleKey, AcpRuleValue>;
  /** 只有 `custom`：招聘时确认过它可能从不请求许可。 */
  noPermissionAcknowledged?: true;
  /**
   * 在哪里跑（8.3）：`cloud` 是它自己的云电脑，这时 `deviceId` 是服务器按它的 id 生成的、`workdirRef` 是固定的，
   * 都不是招聘人的。服务器只给云上的员工写这一项，没有它就是在招聘人配对的电脑上跑。
   */
  runtime?: "cloud" | "device";
};

/**
 * Whether this is an agent shared with you: made public by somebody else, not your own.
 *
 * Written once so the roster (`/`) and the browse screen (`/agents`) can't drift apart on what
 * "shared with you" means — both filter their list through this, not a copy of the rule.
 */
export function isSharedWithYou(agent: AgentProfile): boolean {
  return !agent.mine && agent.visibility === "public";
}

export const agentKeys = {
  all: ["agents"] as const,
  list: (hidden = false) => ["agents", "list", { hidden }] as const,
  detail: (agentId: string) => ["agents", "detail", agentId] as const,
  botRouteDetail: (agentId: string) =>
    ["agents", "bot-route-detail", agentId] as const,
  handoff: (agentId: string) => ["agents", "handoff", agentId] as const,
  capabilities: () => ["agents", "capabilities"] as const,
};

/** What kinds of coworker this deployment can create. */
export type AgentCapabilities = {
  /** Whether a coworker can run on the deployment's own Bot, with no endpoint of its own. */
  builtInAvailable: boolean;
  /**
   * Whether this deployment can give a Bot a computer of its own at all.
   *
   * Only where its computers are made one at a time (the supervisor, or a cluster's sandboxes).
   * Whether the signed-in person may is a different question, answered by the "Isolated Bots"
   * switch in `myCapabilitiesQueryOptions`.
   */
  isolationAvailable: boolean;
};

export function agentCapabilitiesQueryOptions() {
  return queryOptions({
    queryKey: agentKeys.capabilities(),
    queryFn: (): Promise<AgentCapabilities> =>
      client("/api/agents/capabilities", "capabilities", {
        fallback: "无法加载这个部署支持的功能",
      }),
    // Deployment configuration, not data: it cannot change without the server restarting.
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** Which Bots one Bot may hand work to, and whether this deployment lets it. */
export type HandoffGrants = {
  /**
   * Whether the capability is switched on at all.
   *
   * Separate from the grants because the two fail differently: with this false, a grant is a row
   * nothing will ever read, so the screen says so rather than offering a switch wired to nothing.
   */
  enabled: boolean;
  /** Whether the signed-in person may change any of it. Granting is an administrator's. */
  canGrant: boolean;
  /** Bot ids this Bot may address today. */
  reachable: string[];
  /**
   * Whether this Bot can hold such a grant at all.
   *
   * The handing-on tool executes inside this deployment's own run loop, so only a Bot that runs in
   * it can be offered one. False means every grant would be refused, and the screen should say that
   * once instead of letting each switch bounce with the same message.
   */
  grantable: boolean;
};

export function agentListQueryOptions(hidden = false) {
  return queryOptions({
    queryKey: agentKeys.list(hidden),
    queryFn: (): Promise<AgentProfile[]> =>
      client(`/api/agents${hidden ? "?hidden=true" : ""}`, "agents", {
        fallback: "无法加载员工",
      }),
  });
}

/** What summoning answers: the employee now on the roster, and the 1:1 conversation with it. */
export type SummonResult = {
  agent: AgentProfile;
  channelId: string;
  /** False when the summon found what already existed (a copy already held, the 分身). */
  created: boolean;
};

/**
 * 召唤: `POST /api/agents/:agentId/summon`. A full allowance is a 402 whose message the server
 * wrote, so the caller shows `error.message`; the shared query client also opens the plan dialog.
 * Settled either way, the roster and the conversation list are refreshed: a success holds the new
 * 1:1, and a failure after the copy committed (the conversation could not be made) has still left
 * the person's copy on the roster, which a retry finds.
 */
export function summonAgentMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (agentId: string): Promise<SummonResult> => {
      const response = await client(
        `/api/agents/${encodeURIComponent(agentId)}/summon`,
        { method: "POST", fallback: "没能召唤这位员工" },
      );
      return (await response.json()) as SummonResult;
    },
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ["agents", "list"] }),
        queryClient.invalidateQueries({ queryKey: channelKeys.list() }),
      ]),
  });
}

/** Package-defined IDs remain one path segment without changing their stored or cache identity. */
export function agentApiPath(agentId: string): string {
  return `/api/agents/${encodeURIComponent(agentId)}`;
}

export function agentQueryOptions(agentId: string) {
  return queryOptions({
    queryKey: agentKeys.detail(agentId),
    queryFn: (): Promise<AgentProfile> =>
      client(agentApiPath(agentId), "agent", {
        fallback: "无法加载这位员工",
      }),
  });
}

export function agentHandoffQueryOptions(agentId: string) {
  return queryOptions({
    queryKey: agentKeys.handoff(agentId),
    queryFn: (): Promise<HandoffGrants> =>
      client(`${agentApiPath(agentId)}/handoff`, "handoff", {
        fallback: "无法加载它可以求助的员工",
      }),
  });
}

/** What the server said when it tried the endpoint. */
export type ConnectionVerdict =
  | { ok: true; events: string[] }
  | { ok: false; reason: string };

/**
 * Ask the server to reach a coworker's endpoint, from where a run will reach it.
 *
 * A plain function rather than a factory: the answer is about this moment, nothing caches it, and
 * there is no key for anything to invalidate. Fails closed, like the other verdicts here — an
 * endpoint that cannot be tested is reported as unreachable rather than thrown at the form.
 *
 * The unsaved key is sent so the test matches the form as it stands, not as it was last saved.
 */
export async function testAgentConnection(
  endpoint: string,
  key: string,
): Promise<ConnectionVerdict> {
  try {
    const response = await tryClient("/api/agents/test-connection", {
      method: "POST",
      body: {
        endpoint,
        ...(key.trim() ? { headers: { Authorization: key.trim() } } : {}),
      },
    });
    const body = (await response.json().catch(() => null)) as
      | ConnectionVerdict
      | { error?: string }
      | null;
    if (body && "ok" in body) return body;
    return {
      ok: false,
      reason:
        (body as { error?: string } | null)?.error ?? "无法测试这个连接。",
    };
  } catch {
    return { ok: false, reason: "无法测试这个连接。" };
  }
}
