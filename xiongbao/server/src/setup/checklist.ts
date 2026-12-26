import { TEST_ONLY } from "@xiongbao/shared/legal-materials";
import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";
import { supportUrl } from "../brand";
import type { DeploymentConfig } from "../config";
import type { CredentialStatusReader } from "../credentials";
import type { Edition } from "../edition";
import type { ModelCheckOutcome } from "../model-availability-check";
import type { BrokerProvider } from "../plugins/access";

/**
 * The setup checklist: one row for each thing this deployment depends on, and what it says about it.
 *
 * Settings → Setup draws it, and the Settings sidebar counts what needs setup for an admin. It answers what an admin is
 * about to ask after a first run, "what is set up, and what still needs doing", from the server's
 * own configuration and state rather than from a list the app keeps.
 *
 * READY MEANS IT WORKS, NOT THAT SOMETHING IS SET. The model is read from the provider's answer for
 * the key in use now (a key that is present can still be refused). A key nobody has asked the
 * provider about says so ("not checked yet") rather than Ready.
 *
 * PRESENCE AND VERDICTS, NEVER A VALUE. Every fact below is a yes, a no or a state word. A key is
 * "set" because the environment or the vault has one, and nothing here reads, masks, measures or
 * echoes what it is. The outbound read, one `GET /v1/models/<id>` at the provider, is the one the
 * server already makes at boot; "Check again" repeats it (and the computer check), at
 * most once every {@link RECHECK_INTERVAL_MS}. A plain read repeats them too, under the same limit,
 * once an answer could not be had or is older than {@link ANSWER_KEPT_MS}, for the read after it. A
 * definite refusal is not asked again by a read: asking would hear the same refusal, and every
 * signed-in person's read would start a round at the provider and the computers.
 *
 * WHO READS IT DECIDES WHAT IT SAYS. An admin, and somebody trying XiongBao alone on their own
 * machine, is told how to fix each gap: the page to open, or the variable to set. Everybody else is
 * told whether it works and that their admin sets it up, and the response they receive carries no
 * variable name at all. That is the copy rule's line ("Admin is allowed exact names") drawn by the
 * reader rather than by the page: onboarding is a page anybody opens, so the server decides per
 * reader and a member's browser never holds the deployment's configuration vocabulary.
 *
 * A person's own apps have no row here: Connections lists those.
 */

/** How long a "Check again" is answered from the last one, so a held button is not a flood. */
export const RECHECK_INTERVAL_MS = 10_000;

/** How long a working answer from another service is served before a read asks again. */
export const ANSWER_KEPT_MS = 5 * 60_000;

export type SetupRowId = "model" | "computer" | "apps" | "chat" | "legal";

/**
 * How a gap is closed, or null when there is nothing for the reader to do.
 *
 * - `env`: variables to set on the server, by name, and a guide. Only ever sent to an admin.
 * - `page`: a screen in the app that closes it. `path` is in-app, never another origin.
 */
export type SetupFix =
  | {
      kind: "env";
      names: string[];
      /** The deployment's support page (brand `support_url`); absent when it publishes none. */
      docsUrl?: string;
      /** A screen that does the same job, where there is one. */
      page?: { label: string; path: string };
    }
  | { kind: "page"; label: string; path: string; docsUrl?: string };

/**
 * What a row says about its dependency.
 *
 * `ready` works, as far as anything here can tell. `needs_setup` does not, and the row says why.
 * `not_checked` is set up, but nobody has asked whether it works: a model key added since the server
 * started, or one behind a custom endpoint the provider's own check cannot reach.
 */
export type SetupStatus = "ready" | "needs_setup" | "not_checked";

export type SetupRow = {
  id: SetupRowId;
  /** Every row today is the admin's to set up. Kept so a person's own row can join without a shape change. */
  scope: "deployment";
  title: string;
  /** True only where the product cannot answer without it. */
  required: boolean;
  status: SetupStatus;
  /** `status === "ready"`, for a reader that only asks yes or no. */
  ready: boolean;
  /** One sentence: what it gives you when ready, what happens without it when not. */
  detail: string;
  fix: SetupFix | null;
};

export type SetupChecklist = {
  /** `admin` for an admin or a local single-person install; `member` for everybody else. */
  audience: "admin" | "member";
  rows: SetupRow[];
};

/**
 * What the model provider said about the key in use now.
 *
 * `not_checked` when nobody has asked about this key (one added since the last check) or the
 * provider did not answer; `cannot_check` when the key sits behind a custom endpoint, which the
 * provider's own model lookup cannot vouch for.
 */
export type ModelVerdict =
  | "available"
  | "refused_key"
  | "refused_model"
  | "not_checked"
  | "cannot_check";

/**
 * Everything the rows are decided from. Booleans, names and state words, never a value: see the
 * module comment.
 */
export type SetupFacts = {
  model: {
    provider: "openai" | "anthropic";
    /** Where the key the Bots answer with comes from, or null when there is none. */
    source: "plan" | "credential" | "environment" | null;
    verdict: ModelVerdict;
    /** The model the Bots run on, named when the key cannot use it. */
    model: string;
  };
  /** A Bot computer is configured. Absent, its routes are not mounted at all. */
  computer: boolean;
  computerStatus?: SetupStatus;
  /**
   * A broker for apps beyond the ones an admin adds, and which one this deployment would use
   * (Composio, or Arcade since X5). Absent, Composio, as before.
   */
  apps: { configured: boolean; provider?: BrokerProvider };
  /** The OpenTag pairing that carries Slack and Microsoft Teams. */
  chat: boolean;
  /**
   * What still keeps the privacy policy and the terms from being published, each item in words; empty when
   * they are. Absent where nobody signs in, which has no one to publish them to.
   */
  legal?: readonly string[];
};

const KEY_NAME = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
} as const;
const PROVIDER_NAME = { openai: "OpenAI", anthropic: "Anthropic" } as const;
const BROKER = {
  composio: { key: "COMPOSIO_API_KEY" },
  arcade: { key: "ARCADE_API_KEY" },
} as const;

/*
 * 每一行的字都是界面上的字：部署设置把它们原样画在中文界面里（反重力审计 P1-5），所以写成中文。
 * 专有名词（OpenAI、Slack、Microsoft Teams）和模型名照原样；管理员要设置的变量名只放在修法的 `names` 里。
 */

/** What a member is told about a dependency that is set up and was never checked. */
const MEMBER_NOT_CHECKED = "已经设置，但还没检查过。";

/** What a member is told about a gap: their admin sees to it. */
const MEMBER_GAP = "由管理员设置。";

/** The rows for one reader. Pure, so every branch can be pinned without a server. */
export function setupRows(
  facts: SetupFacts,
  options: {
    productName: string;
    audience: "admin" | "member";
    /** The personal edition has no Slack and Teams row. Absent, a team deployment's rows. */
    edition?: Edition;
  },
): SetupRow[] {
  const { productName: product, audience } = options;
  const admin = audience === "admin";
  /*
   * THE PERSONAL EDITION HAS NO MEMORY AND NO ADMIN. Its one person is told what the back end keeps
   * there (conversations and skills, as This computer and the Desktop status window say), what
   * "more apps" adds to the apps XiongBao comes with, and the Settings pages it calls Keys and
   * Computer. A team deployment's rows are unchanged.
   */
  const personal = options.edition === "personal";

  /**
   * A row as its reader should see it. A member is told it works, that it is not checked yet, or
   * that their admin sets it up, and is handed no fix: the variable names stay on the server.
   */
  const deployment = (row: {
    id: SetupRowId;
    title: string;
    required: boolean;
    status: SetupStatus;
    readyDetail: string;
    gapDetail: string;
    fix: SetupFix | null;
  }): SetupRow => ({
    id: row.id,
    scope: "deployment",
    title: row.title,
    required: row.required,
    status: row.status,
    ready: row.status === "ready",
    detail:
      row.status === "ready"
        ? row.readyDetail
        : admin
          ? row.gapDetail
          : row.status === "not_checked"
            ? MEMBER_NOT_CHECKED
            : MEMBER_GAP,
    fix: row.status === "ready" || !admin ? null : row.fix,
  });

  const rows = [
    deployment({
      id: "model",
      title: "模型",
      required: true,
      ...modelRow(facts.model, product, personal),
    }),
    deployment({
      id: "computer",
      title: "员工的电脑",
      required: false,
      ...computerRow(
        facts.computer
          ? (facts.computerStatus ?? "not_checked")
          : "needs_setup",
        personal,
      ),
    }),
    deployment({
      id: "apps",
      title: "更多应用",
      required: false,
      status: facts.apps.configured ? "ready" : "needs_setup",
      readyDetail: personal
        ? `除了${product}自带的应用，你还能连接更多应用。`
        : "除了管理员添加的应用，大家还能连接更多应用。",
      gapDetail: personal
        ? `没有它，你只能连接${product}自带的应用。`
        : "没有它，大家只能连接管理员添加的应用。",
      fix: {
        kind: "env",
        names: [BROKER[facts.apps.provider ?? "composio"].key],
        docsUrl: supportUrl(),
      },
    }),
    deployment({
      id: "chat",
      title: "Slack 和 Teams",
      required: false,
      status: facts.chat ? "ready" : "needs_setup",
      readyDetail: `大家可以在 Slack 和 Microsoft Teams 里和${product}对话。`,
      gapDetail: `没有它，大家只能在这里和${product}对话。`,
      fix: {
        kind: "env",
        names: ["OPENTAG_SHARED_SECRET", "OPENTAG_URL"],
        docsUrl: supportUrl(),
      },
    }),
    ...(facts.legal ? [deployment(legalRow(facts.legal))] : []),
  ];
  /*
   * NO SLACK AND TEAMS ROW ON THE PERSONAL EDITION. Its one person installed XiongBao Desktop and
   * has no server environment to set variables in, so "Set OPENTAG_SHARED_SECRET and OPENTAG_URL,
   * then restart" was an instruction nobody there can follow, and it kept "1 needs setup" in the
   * Settings sidebar for good. A team deployment's admin still gets the row.
   */
  return options.edition === "personal"
    ? rows.filter((row) => row.id !== "chat")
    : rows;
}

/**
 * The Bot computer row. Not checked is the usual state of one that is set up where a provider
 * makes computers: a computer starts when a Bot first needs one, and until then none is running to
 * ask. The one shared computer always answers, so it is never this (`createComputerCheck`). Its fix
 * is the page where computers show up, because the variables are already set.
 */
function computerRow(status: SetupStatus, personal: boolean) {
  const readyDetail = "员工可以上网浏览，也能处理文件。";
  if (status === "not_checked")
    return {
      status,
      readyDetail,
      gapDetail: "已经设置好了。员工第一次需要电脑时才会启动一台。",
      fix: personal
        ? {
            kind: "page" as const,
            label: "电脑与设备",
            path: "/settings/computer",
          }
        : {
            kind: "page" as const,
            label: "电脑与设备",
            path: "/admin/computers",
          },
    };
  return {
    status,
    readyDetail,
    gapDetail: "没有它，员工没法上网浏览，也没法处理文件。",
    fix: {
      kind: "env" as const,
      names: ["AGENT_COMPUTER_URL", "COMPUTER_TOKEN"],
      docsUrl: supportUrl(),
    },
  };
}

/** No fix to click: the values are the company's own, and they go in the deployment's files. */
function legalRow(problems: readonly string[]) {
  return {
    id: "legal" as const,
    title: "隐私政策和用户协议",
    required: false,
    status:
      problems.length === 0 ? ("ready" as const) : ("needs_setup" as const),
    readyDetail: "登录页和设置里都能打开，新注册的人要先同意。",
    gapDetail: problems.includes(TEST_ONLY)
      ? `已经公布，但${TEST_ONLY}。`
      : `还没有公布，请补齐部署包 legal 目录里的这些内容：${problems.join("；")}。`,
    fix: null,
  };
}

/** The model row, from where its key comes from and what the provider last said about that key. */
function modelRow(
  model: SetupFacts["model"],
  product: string,
  personal: boolean,
) {
  const provider = PROVIDER_NAME[model.provider];
  const fix: SetupFix = {
    kind: "env",
    names: [KEY_NAME[model.provider]],
    docsUrl: supportUrl(),
    page: personal
      ? { label: "密钥页", path: "/settings/credentials" }
      : { label: "密钥页", path: "/admin/credentials" },
  };
  const readyDetail = `${product}用它回答你。`;
  if (model.source === null)
    return {
      status: "needs_setup" as const,
      readyDetail,
      gapDetail: `没有模型密钥，${product}没法回答。`,
      fix,
    };
  // A subscription plan answers without a key of ours, so there is no key to ask about.
  if (model.source === "plan")
    return { status: "ready" as const, readyDetail, gapDetail: "", fix };
  switch (model.verdict) {
    case "available":
      return { status: "ready" as const, readyDetail, gapDetail: "", fix };
    case "refused_key":
      return {
        status: "needs_setup" as const,
        readyDetail,
        gapDetail: `${provider} 拒绝了这个模型密钥，${product}没法回答。`,
        fix,
      };
    case "refused_model":
      return {
        status: "needs_setup" as const,
        readyDetail,
        gapDetail: `这个模型密钥用不了 ${model.model}，${product}没法回答。`,
        fix,
      };
    case "cannot_check":
      return {
        status: "not_checked" as const,
        readyDetail,
        gapDetail: `密钥已设置。${product}没法检查自定义的接口地址。`,
        fix: null,
      };
    case "not_checked":
      return {
        status: "not_checked" as const,
        readyDetail,
        gapDetail: `密钥已设置，但还没检查过。点「再检查一遍」去问 ${provider}。`,
        fix: null,
      };
  }
}

/**
 * The provider's answer about the key in use now.
 *
 * A check about another key says nothing about this one: the stamp names the key the check was
 * made with (see {@link modelKeyOf}), and a key added or rotated since is "not checked yet". Only a
 * definite answer counts: a 401 or 403 on the key, a 404 on the model, a 2xx. "Could not ask" is
 * not evidence either way.
 */
export function modelVerdict(
  check: { outcome: ModelCheckOutcome; stamp: string | null } | undefined,
  stamp: string | null,
): ModelVerdict {
  if (!check || stamp === null || check.stamp !== stamp) return "not_checked";
  const { outcome } = check;
  if (outcome.kind === "available") return "available";
  // Skipped with a key in hand means a custom endpoint: the provider's own lookup cannot vouch.
  if (outcome.kind === "skipped") return "cannot_check";
  if (outcome.line.type === "model-credential-rejected") return "refused_key";
  if (outcome.line.type === "model-unavailable") return "refused_model";
  return "not_checked";
}

/**
 * Where the key the built-in Bots answer with comes from, in the order the runtime resolves it, and
 * a stamp naming that one key.
 *
 * The stamp is what tells a check about this key from a check about the one before it: the vault
 * row's id (rotating a key writes a new row), or the source's name for the environment and a plan,
 * which cannot change without a restart. An id, never anything read from the secret.
 */
export async function modelKeyOf(input: {
  plan: boolean;
  provider: "openai" | "anthropic";
  keyId: string;
  credentials: CredentialStatusReader;
  environment: Record<string, string | undefined>;
}): Promise<{
  source: SetupFacts["model"]["source"];
  stamp: string | null;
}> {
  // A subscription plan answers without any key (see `planModelForEnvironment`).
  if (input.plan) return { source: "plan", stamp: "plan" };
  // The vault before the environment, as `resolveModelApiKey` reads them. Statuses only: the list
  // carries no secret, so nothing here could hold one even by mistake.
  const stored = (await input.credentials.list()).find(
    (credential) =>
      credential.kind === "model" &&
      credential.provider === input.provider &&
      credential.keyId === input.keyId &&
      credential.revokedAt === null,
  );
  if (stored) return { source: "credential", stamp: `credential:${stored.id}` };
  return input.environment[KEY_NAME[input.provider]]?.trim()
    ? { source: "environment", stamp: "environment" }
    : { source: null, stamp: null };
}

/** What the route needs: the product's name, the facts, and a way to ask again. */
export type SetupSources = {
  productName: string;
  /** Which product this is: the personal edition leaves out rows its one person cannot act on. */
  edition?: Edition;
  /** A local install for one person, whose only reader is the person running it. */
  localEvaluation: boolean;
  /**
   * The facts, from the last answers that are all in. Reading them also asks again, in the
   * background, when one of those answers failed or is older than {@link ANSWER_KEPT_MS}.
   */
  facts: () => Promise<SetupFacts>;
  /** Ask the model provider and the computers again. Resolves when both have answered. */
  recheck: () => Promise<void>;
};

/**
 * The facts read from this server's configuration and stores.
 *
 * Built once at boot and asked on every request, so a credential added a moment ago shows up on the
 * next read. The verdicts that need another service, the model provider's answer and the
 * computers', are kept from the last time they were asked, and asked
 * again on `recheck` or by a read that finds one failed or old.
 *
 * A read is answered from the last round of answers that is all in, never from one still being
 * asked, so it waits only at boot, before there is any answer to give. A fleet slow to answer a
 * recheck holds up the Check again that asked, and no read.
 */
export function createSetupSources(input: {
  productName: string;
  config: Pick<DeploymentConfig, "singleUser" | "edition">;
  environment: Record<string, string | undefined>;
  model: {
    provider: "openai" | "anthropic";
    keyId: string;
    defaultModel: string;
    plan: boolean;
    /** One read of the provider's model endpoint with the key in use now. Never rejects. */
    check?: () => Promise<ModelCheckOutcome>;
  };
  credentials: CredentialStatusReader;
  /** The answer the boot check got, with the stamp of the key it asked about. */
  modelCheckAtBoot?: Promise<
    { outcome: ModelCheckOutcome; stamp: string | null } | undefined
  >;
  computer: boolean;
  /** Authenticated reachability and policy delivery, with per-operation deadlines and no wake. */
  computerCheck?: () => Promise<SetupStatus>;
  apps: SetupFacts["apps"];
  chat: boolean;
  legal?: SetupFacts["legal"];
}): SetupSources {
  const keyFacts = {
    plan: input.model.plan,
    provider: input.model.provider,
    keyId: input.model.keyId,
    credentials: input.credentials,
    environment: input.environment,
  };

  const askComputer = async (): Promise<SetupStatus> => {
    if (!input.computer) return "needs_setup";
    if (!input.computerCheck) return "not_checked";
    try {
      // The fleet check owns its operation deadlines; one push's budget cannot cover the fleet.
      return await input.computerCheck();
    } catch {
      return "needs_setup";
    }
  };
  /** One round of asking, and when it started. */
  type Round = {
    at: number;
    modelCheck: Promise<
      { outcome: ModelCheckOutcome; stamp: string | null } | undefined
    >;
    computerStatus: Promise<SetupStatus>;
  };
  // The round a read is answered from: boot's, until a later one is all in.
  let kept: Round = {
    at: Date.now(),
    modelCheck: (input.modelCheckAtBoot ?? Promise.resolve(undefined)).catch(
      () => undefined,
    ),
    computerStatus: askComputer(),
  };
  let lastRecheck: { at: number; done: Promise<void> } | null = null;

  const recheck = () => {
    const now = Date.now();
    if (lastRecheck && now - lastRecheck.at < RECHECK_INTERVAL_MS)
      return lastRecheck.done;
    const check = input.model.check;
    const round: Round = {
      at: now,
      computerStatus: askComputer(),
      modelCheck: check
        ? (async () => {
            const { stamp } = await modelKeyOf(keyFacts);
            return stamp === null
              ? undefined
              : { outcome: await check(), stamp };
          })().catch(() => undefined)
        : kept.modelCheck,
    };
    const done = Promise.all([round.modelCheck, round.computerStatus]).then(
      () => {
        // A slow round can finish after a later one: the later answer stays.
        if (round.at >= kept.at) kept = round;
      },
    );
    lastRecheck = { at: now, done };
    return done;
  };

  return {
    productName: input.productName,
    edition: input.config.edition,
    localEvaluation: input.config.singleUser,
    facts: async () => {
      const round = kept;
      const [key, check, computerStatus] = await Promise.all([
        modelKeyOf(keyFacts),
        round.modelCheck,
        round.computerStatus,
      ]);
      const facts: SetupFacts = {
        model: {
          provider: input.model.provider,
          source: key.source,
          verdict: modelVerdict(check, key.stamp),
          model: input.model.defaultModel,
        },
        computer: input.computer,
        computerStatus,
        apps: input.apps,
        chat: input.chat,
        ...(input.legal ? { legal: input.legal } : {}),
      };
      if (Date.now() - round.at >= ANSWER_KEPT_MS || unanswered(facts)) {
        // For the next read, so this one never waits on it. A round that throws keeps the answers
        // it would have replaced, and Check again reports it.
        recheck().catch(() => {});
      }
      return facts;
    },
    recheck,
  };
}

/**
 * Whether an answer from another service could not be had, which a read asks again for: the provider
 * has not answered about the key in use. A definite answer waits for Check again or for the answer to
 * grow old, refusals included: the provider refusing the key or the model, and a computer refusing its policy are not changed by
 * asking again, and asking would start a round on every signed-in person's read.
 */
function unanswered(facts: SetupFacts): boolean {
  const { model } = facts;
  const keyInHand =
    model.source === "credential" || model.source === "environment";
  return keyInHand && model.verdict === "not_checked";
}

/**
 * `GET /` answers the checklist for whoever is signed in. `POST /check` asks the model provider
 * and the computers again first, then answers the same way.
 */
export function createSetupRoutes(
  sources: SetupSources,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser);
  routes.onError((error, context) => {
    console.error(
      JSON.stringify({
        type: "setup-checklist-route-error",
        error: error.name,
        timestamp: new Date().toISOString(),
      }),
    );
    return context.json(
      { error: "Couldn't check your setup. Try again." },
      503,
    );
  });
  const answer = async (context: {
    var: AppVariables;
    json: (body: { checklist: SetupChecklist }) => Response;
  }) => {
    const audience =
      context.var.actor.role === "admin" || sources.localEvaluation
        ? "admin"
        : "member";
    const facts = await sources.facts();
    return context.json({
      checklist: {
        audience,
        rows: setupRows(facts, {
          productName: sources.productName,
          audience,
          ...(sources.edition ? { edition: sources.edition } : {}),
        }),
      },
    });
  };
  routes.get("/", (context) => answer(context));
  routes.post("/check", async (context) => {
    await sources.recheck();
    return answer(context);
  });
  return routes;
}
