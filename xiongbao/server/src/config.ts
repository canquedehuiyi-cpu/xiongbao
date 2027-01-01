import { createHash } from "node:crypto";
import { findInvalidTrustedProxies } from "@better-auth/core/utils/ip";
import { envName } from "@xiongbao/shared/env-name";
import { listenPort } from "@xiongbao/shared/listen-port";
import {
  addressesBeyondThisMachine,
  deploymentAddresses,
  isLoopbackHost,
} from "@xiongbao/shared/this-machine";
/**
 * What the runtime can do, and it has exactly one answer: durable threads and memory live in this
 * deployment's own PostgreSQL. Configuration the product cannot function without belongs at the boot
 * boundary, and configuration it can never use does not belong there either.
 */
import { singleUserEnabled } from "./auth/dev-actor";
import { normalizeDomain } from "./auth/email-domain";
import { organizationAuthority } from "./auth/organization";
import { productName } from "./brand";
import type { ActionPolicy } from "./computer/policy";
import { parseActionPolicy } from "./computer/policy-store";
import {
  type TranscriptionConfig,
  transcriptionConfig,
} from "./dictation/config";
import { type Edition, parseEdition } from "./edition";
import type { BrokerProvider } from "./plugins/access";
import {
  type OboResource,
  parseOboResources,
  xiongBaoResources,
} from "./plugins/entra-access";
import { type VoiceConfig, voiceConfig } from "./voice/config";
import { type WebBotAuth, webBotAuthFromEnv } from "./web-bot-auth";
import {
  type PhoneTasksConfig,
  phoneTasksConfig,
  type XiongbaoAccountConfig,
  xiongbaoAccountConfig,
} from "./xiongbao-account/config";

/**
 * Where a conversation's durable history lives: this deployment's own
 * `threads`/`thread_runs`/`thread_run_events` tables, through the runtime's SSE-mode runner seam.
 */
export type RuntimeCapabilities = {
  mode: "local";
  durableHistory: true;
};

export type DockerComputerConfig = {
  provider: "docker";
  baseUrl: string;
  supervisorToken?: string;
  token?: string;
  allowPrivateHosts: boolean;
  policy?: ActionPolicy;
};

export type SharedComputerConfig = {
  provider: "shared";
  baseUrl: string;
  token?: string;
  allowPrivateHosts: boolean;
  policy?: ActionPolicy;
};

/**
 * A computer each, created by the cluster.
 *
 * The namespace is the whole scope: the service account this runs under may manage Sandboxes there
 * and nowhere else, which is a smaller blast radius than the Docker supervisor's, since that one
 * holds a socket that is root-equivalent on its host.
 */
export type SandboxComputerConfig = {
  provider: "sandbox";
  namespace: string;
  idleAfterMs: number;
  /** Where the chart mounted the shape of a computer. */
  templateFile: string;
  token?: string;
  allowPrivateHosts: boolean;
  policy?: ActionPolicy;
};

export type ComputerConfig =
  | DockerComputerConfig
  | SharedComputerConfig
  | SandboxComputerConfig;

/**
 * Who a deployment lets in, and through which front door.
 *
 * One identity provider is a product decision somebody else already made. A company running this
 * has Google or Entra or Okta and is not going to acquire another, so the shape here is a set of
 * optional providers rather than one required one, and the deployment turns on whichever it has.
 */
export type AuthProviderId = "google" | "microsoft" | "okta" | "github";

/** An OAuth client, as every provider here needs one. */
export type OAuthClient = { clientId: string; clientSecret: string };

export type MicrosoftAuthConfig = OAuthClient & {
  tenantId: string;
  apiScope: string;
  allowedClients: string[];
  /**
   * The company systems a server may be reached on as the signed-in person, each bound to the one
   * host its tokens may go to, from MICROSOFT_OAUTH_OBO_RESOURCES (`<resource>=<host>`, X6). Absent
   * when unset, and then no server can be marked: an XiongBao admin does not decide alone which
   * resource everybody's delegated token is minted for and where it is sent. XiongBao's own API and
   * Microsoft's first-party resources are refused here at start-up. See `plugins/entra-access.ts`.
   */
  oboResources?: OboResource[];
};

export type GithubAppConfig = {
  clientId: string;
  clientSecret: string;
};

/**
 * Who may make a new account. `invite`: whoever was invited, is in a directory this deployment connected,
 * or arrives at an address a provider verified and the configuration names. `open`: anybody.
 * See `auth/sign-up-gate.ts`.
 */
export type SignUpMode = "invite" | "open";

export type AuthConfig = {
  baseUrl: string;
  secret: string;
  trustedOrigins: string[];
  initialAdminEmails: string[];
  signUp: SignUpMode;
  /**
   * Email domains this deployment admits, on top of whatever the provider decided.
   *
   * Empty means no opinion, which is what every deployment running today already does. See
   * `auth/email-domain.ts` for why the provider's own answer is not this question.
   */
  allowedEmailDomains: string[];
  /**
   * The reverse proxies in front of this server, as addresses or ranges: whose `X-Forwarded-For` says who
   * is asking. Anybody else's is the caller's own word. See `clientAddress` in `request-trust.ts`.
   */
  trustedProxies?: string[];
  google?: OAuthClient;
  /**
   * `tenantId` decides who may sign in at all, so it is not a detail. `common` admits any Microsoft
   * account including personal ones, `organizations` any work or school account anywhere, and a GUID
   * admits one directory. A deployment that wants only its own company needs the GUID.
   *
   * `apiScope` is XiongBao's own API in Entra, as a scope: what a person's app asks for a token to
   * XiongBao with, and what XiongBao asks for from a person's stored sign-in before exchanging it on
   * their behalf (`auth/entra.ts`). `api://<client id>/.default` unless MICROSOFT_OAUTH_API_SCOPE says
   * otherwise.
   *
   * `allowedClients` is which apps may call XiongBao with a person's token, by application (client)
   * id, lower-cased: a token's `azp` must be one of them. Entra issues a token for XiongBao's API to
   * any app a person or an admin consents to, so the token alone does not say the app is one this
   * company meant. Empty, from MICROSOFT_OAUTH_ALLOWED_CLIENTS unset, no app's token is taken.
   */
  microsoft?: MicrosoftAuthConfig;
  /** Okta is an OIDC provider rather than a named one, so it is identified by its issuer. */
  okta?: OAuthClient & { issuer: string };
  /**
   * GitHub, for a self-serve tenant that has neither a company directory nor a Google account.
   *
   * A GitHub address is only as good as GitHub's own `verified` flag on it, and Better Auth's
   * provider carries that flag through as `emailVerified` (false when GitHub does not vouch for it),
   * so an unverified GitHub address never links onto an existing account here.
   */
  github?: OAuthClient;
};

/**
 * The providers this deployment can actually sign somebody in with.
 *
 * Ordered, and deliberately not alphabetically: this is the order the buttons appear in, and it is
 * fixed here rather than left to object key order so the sign-in screen cannot change shape because
 * of how a configuration happened to be written.
 */
export function configuredAuthProviders(
  auth: AuthConfig | undefined,
): AuthProviderId[] {
  if (!auth) return [];
  const providers: AuthProviderId[] = [];
  if (auth.google) providers.push("google");
  if (auth.microsoft) providers.push("microsoft");
  if (auth.okta) providers.push("okta");
  if (auth.github) providers.push("github");
  return providers;
}

/**
 * Whether this deployment answers Better Auth's `/sign-up/email` and `/sign-in/email`.
 *
 * ONE FUNCTION, because two copies of this would drift and the browser would then offer a form whose
 * endpoint refuses it: `index.ts` builds Better Auth — and with it the password routes — under exactly
 * this condition, and `/api/capabilities` projects this so the sign-in screen draws the password form
 * only where signing in that way is actually possible. An external authority owns identity in the
 * `organizationAuthUrl` case, and it never registered those routes.
 */
export function emailPasswordAvailable(config: DeploymentConfig): boolean {
  return Boolean(config.auth) && !config.organizationAuthUrl;
}

export type ManagedAgentConfig = {
  /** The bundled Bot, absent when this deployment's provider cannot run it. */
  endpoint?: URL;
  /** Secret sent only to endpoints this deployment runs. Never stored in an agent row. */
  token: string;
  /**
   * The harness picked during setup, when there is one.
   *
   * Also an endpoint this deployment runs: its container was started by this deployment, on a port
   * it chose, holding this token. It gets the same header for the same reason.
   */
  alsoRun?: URL;
};

/**
 * How far one Bot handing work to another may go.
 *
 * NUMBERS A DEPLOYMENT CHOOSES, not constants. A small team and a company running this across
 * departments want different answers, and neither should have to edit code to get one.
 *
 * Both defaults are deliberately mean. A hop costs a whole agent turn at the other end, fan-out
 * shapes cost several times a single run because each Bot spends its own full budget, and on a
 * cluster a hop to a Bot whose computer is asleep also pays a pod resume. One level of delegation is
 * what most systems allow by default, and a deployment that wants more can say so.
 */
export type HandoffCaps = {
  /** How many Bots deep a chain may go. `0` switches the whole capability off. */
  maxDepth: number;
  /** How many other Bots one run may address. */
  maxPerRun: number;
};

/**
 * Which requests a single-user deployment admits as its one administrator.
 *
 * `thisMachineOnly` is true for a server running on the person's own machine (XiongBao Desktop,
 * `scripts/start.sh`, `bun run dev`) with no address beyond it configured: only a caller connecting
 * from this machine's loopback is the administrator. False in a container, where every caller arrives
 * through the engine's network and none of them is on loopback, and wherever the operator named an
 * address on their network, which is them saying other machines reach it.
 *
 * `hosts` are the names, besides this machine's loopback names, a request may be addressed to: the
 * hosts of the configured URLs. A request addressed to any other name is a page whose name an attacker
 * pointed at this machine (DNS rebinding), which is same-origin with itself and sends no telling
 * `Origin`. Where `thisMachineOnly` is false, any IP address is accepted too: a name can be rebound,
 * an address typed into the browser cannot.
 */
export type SingleUserAccess = {
  thisMachineOnly: boolean;
  hosts: string[];
};

export type DeploymentConfig = {
  /**
   * Memory sources and background research XiongBao switches on for each person (memory/defaults.ts).
   * Both on unless XIONGBAO_MEMORY_SOURCE_DEFAULTS or XIONGBAO_PROACTIVE_DEFAULTS is "false" or "0".
   * Switching either off stops new defaults and leaves every existing row as it is.
   */
  memoryDefaults: { sources: boolean; research: boolean };
  /** 用熊宝账号登录（XIONGBAO_ACCOUNT_URL）。没设就没有这个登录方式。 */
  xiongbaoAccount?: XiongbaoAccountConfig;
  /** 熊宝手机端远程派任务（PHONE_MCP_KEY）。没设就没有那个接口。 */
  phoneTasks?: PhoneTasksConfig;
  /** Audio configuration is independent of agent model providers. */
  transcription?: TranscriptionConfig;
  voice?: VoiceConfig;
  /** The port the API listens on. Named `PORT` or `SERVER_PORT`; see `serverPort`. */
  port: number;
  databaseUrl: string;
  /** Dedicated restricted identity writer; bootstrap refuses an absent URL. */
  roleWriterDatabaseUrl?: string;
  keyEncryptionKey: string;
  /**
   * Authentication for the bundled Bot and/or the installed picked harness.
   *
   * The bundled endpoint is optional: plan credentials can run a picked harness without it.
   * Its presence, not this auth configuration, determines whether a bundled Bot is available.
   */
  managedAgent?: ManagedAgentConfig;
  /**
   * Private addresses an agent may be registered at, named one at a time.
   *
   * WHY THIS EXISTS. `AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS` is a floor, not a permission: it opens this
   * deployment's whole network, to browsing and to agent endpoints alike, which is why a production
   * deployment refuses to start with it on. That left bring-your-own-agent — a headline capability —
   * unusable in the image people are told to deploy, because a company's own agent legitimately lives
   * at an internal address and the only way to reach it was to drop the floor.
   *
   * So the address is named instead. Nothing else is opened, browsing is not widened, and the
   * never-allowed list is still checked first, so the metadata address cannot be named back in.
   * Empty by default, which is the same posture as before for anybody who does not set it.
   */
  agentEndpointAllowedHosts: ReadonlySet<string>;
  /**
   * The name this server's container reaches the person's machine by, from
   * `XIONGBAO_THIS_MACHINE_HOST`. XiongBao Desktop sets it (`host.docker.internal`), because there the
   * server runs in a container and `127.0.0.1` is the container, so an agent the person registers on
   * their own loopback is dialled through this name (`onThisMachine` in agents/endpoint.ts). Absent
   * wherever the server is a host process or hosted, and nothing is translated.
   */
  thisMachineHost?: string;
  /**
   * What this deployment calls itself, when more than one shares an Intelligence project.
   *
   * Absent, the tenant package's id stands in, which separates deployments running different
   * packages but not a copy of one running alongside the original. See channels/thread-identity.ts.
   */
  deploymentId: string | undefined;
  /**
   * The XiongBao release this server runs, such as `v0.3.1`, from XIONGBAO_BUILD_VERSION: release CI
   * bakes it into the image, and XiongBao Desktop sets it from the release it installed. Absent in
   * development and in a local image build.
   */
  version?: string;
  /**
   * The key this deployment talks to Composio with, the broker that holds people's accounts for a
   * few hundred apps so a Bot can act in Gmail or Slack without an OAuth client of this
   * deployment's own registered with each of them.
   *
   * Optional, and undefined is the ordinary state rather than a degraded one. A deployment that has
   * not bought Composio is not a deployment missing something: there is nothing to connect, nothing
   * to grant and no Composio tool for a Bot to call, what remains on screen is one row that goes
   * nowhere under More apps on the admin Plugins page naming this variable, and nothing else it does
   * is any worse for that.
   *
   * Nothing here validates the key. There is no shape to check it against and no call worth making
   * at boot to find out, so the first real request is what says whether it works — which is also
   * where a key that was revoked last week would have surfaced regardless.
   */
  composioApiKey: string | undefined;
  /**
   * 这个部署与 Arcade（第二个连接应用提供商）通信用的 key。与 Composio 的 key 一样可选，
   * 不在启动时校验。只配它时 Arcade 是活动的 broker；两个都配时由 {@link brokerProvider} 决定。
   * 没设置时不出现在配置里，部署的行为与以前完全一样。
   */
  arcadeApiKey?: string;
  /**
   * 运维指明的 broker，来自 `XIONGBAO_BROKER_PROVIDER`。这里只读取并校验取值；哪个提供商活动由
   * `plugins/provider-wiring.ts` 决定。没设置时不出现在配置里。
   */
  brokerProvider?: BrokerProvider;
  /** GitHub App user sign-in, so people can link their GitHub account. Both or neither of GITHUB_APP_CLIENT_ID / GITHUB_APP_CLIENT_SECRET. */
  githubApp?: GithubAppConfig;
  /**
   * Where this deployment is reached from outside, with no trailing slash.
   *
   * Needed because an OAuth redirect URI has to match what an administrator registered with the
   * vendor character for character, and it is shown on the Plugins page for them to copy. Built from
   * configuration rather than from the incoming request: a redirect URI assembled out of a Host
   * header is one an attacker has a say in.
   *
   * `XIONGBAO_PUBLIC_URL` when set, otherwise `BETTER_AUTH_URL`, which is the same public address for
   * every deployment that has real sign-in. Undefined only where neither exists, which is a local
   * deployment running without authentication — and there is nothing to connect there anyway.
   */
  publicUrl: string | undefined;
  /**
   * The key Bots' browsers sign their requests with, and the address its public half is published
   * under. Undefined when Web Bot Auth is off; see `web-bot-auth.ts` for when that is.
   */
  webBotAuth?: WebBotAuth;
  /**
   * Where the browser app is served from, with no trailing slash.
   *
   * Separate from {@link DeploymentConfig.publicUrl} because they are genuinely two addresses: the
   * app is a Vite process on its own port locally, and the API is another. An OAuth callback lands on
   * the API and has to send the person back to a page, so a relative redirect would put them on the
   * API's origin, where no page exists.
   *
   * `XIONGBAO_APP_URL` when set, otherwise the first `TRUSTED_ORIGINS` entry, which is already defined
   * as where the app is served from. Falls back to the API's own public URL, which is right for a
   * deployment serving both from one origin.
   */
  appUrl: string | undefined;
  tenantPackageDirectory: string;
  runtime: RuntimeCapabilities;
  /**
   * How long a Bot's stream may say nothing before this deployment ends the turn, in milliseconds.
   *
   * Zero means no watchdog, and an unset variable means zero. A turn that is ended is a turn
   * somebody loses, so a deployment that has not said it wants that gets the behaviour it already
   * had. `.env.example` ships a value, so a new clone starts with the watch on and an upgraded
   * deployment does not acquire it without being asked.
   */
  agentStallTimeoutMs: number;
  /**
   * How many days of audit trail this deployment keeps, or undefined to keep everything.
   *
   * Undefined by default. Deleting somebody's audit trail because a default said so is the worse of
   * the two failures, and a deployment that has not thought about retention should keep everything
   * until it has.
   */
  auditRetentionDays: number | undefined;
  oauth: {
    google?: { clientId: string; clientSecret: string };
  };
  auth?: AuthConfig;
  /** Customer XiongBao authority for employee desktop sessions, separate from Intelligence. */
  organizationAuthUrl?: string;
  /**
   * Admit everybody as one fixed administrator instead of requiring sign-in.
   *
   * True only when no identity provider is configured. See auth/dev-actor.ts for what stops this
   * reaching somewhere other people can get to.
   */
  singleUser: boolean;
  /**
   * Which requests single-user mode admits as its administrator. Undefined unless {@link singleUser}.
   *
   * The flag says there is one person. It cannot say that every request is theirs, and before this,
   * every request was: a page on any website could drive the install, anybody on the same network
   * could reach it, and a name an attacker controls could be pointed at it. See `request-trust.ts`.
   */
  singleUserAccess?: SingleUserAccess;
  /**
   * The origins this deployment's own pages are served from, besides the server's own: the public URL,
   * the app's URL, `TRUSTED_ORIGINS`, and in single-user mode the app's port on this machine's loopback
   * names and on each of those addresses' hosts. A browser request from any other origin may read nothing
   * and change nothing (`request-trust.ts`).
   *
   * Origins, not URLs: `scheme://host:port`, as a browser writes its `Origin` header.
   */
  browserOrigins: string[];
  /** Which product this is. `personal` requires single-user mode and the one shared computer. */
  edition: Edition;
  /** Names XiongBao on the analytics the runtime already sends. Off with XIONGBAO_ACCESSIBILITY_DISABLED. */
  accessibility: boolean;
  /**
   * Whether a Bot may answer with an interface it wrote itself.
   *
   * This is not the component catalogue. A component is something this deployment holds: it was
   * either compiled into the build or authored in the playground, an administrator granted it to a
   * Bot, and all a Bot decides is which of them to draw. Here there is nothing to grant, because
   * there is nothing yet — the Bot writes the markup, the styles and the script for this one answer,
   * and they are gone when the conversation moves on.
   *
   * A deployment switch rather than a per-Bot grant because the SDK offers no seam for one. The
   * interface is painted from activity events that only the runtime middleware emits, and the tool
   * the model calls is registered by the browser for every Bot the moment that middleware is on.
   * Narrowing the middleware to some Bots would leave the rest able to call the tool and draw
   * nothing at all, which is a worse answer than never offering it.
   *
   * On by default. A deployment that cannot allow generated interfaces can explicitly opt out with
   * XIONGBAO_GENERATIVE_UI=false or XIONGBAO_GENERATIVE_UI=0.
   *
   * What it runs is sandboxed by the SDK, in an iframe with no same-origin access to this app, so a
   * generated interface reaches this deployment's data only through what the host hands it. This
   * deployment hands it nothing. It can load libraries from a CDN, which is the part a deployment
   * that must not reach the public internet from a browser tab needs to weigh.
   */
  generativeUi: boolean;
  /**
   * Whether the signed-in app shows the banner offering help self-hosting XiongBao.
   *
   * Off by default: the bar links to a support address, and a deployment that never set one has
   * nowhere honest to send people. An operator turns it on with XIONGBAO_SELF_HOST_BANNER=true, and
   * the app still hides it unless the tenant package carries a support URL. This is the operator's
   * switch only; a deployment on a paid Intelligence plan hides the bar too (self-host-banner.ts).
   */
  selfHostBanner: boolean;
  /**
   * Where a person gets the desktop app for their own computer (XIONGBAO_DEVICE_DOWNLOAD_URL), as
   * 电脑与设备 links to it. Unset, the page says to ask an administrator for the installer: this
   * server does not know where its operator keeps one, and a guessed link would be a broken one.
   */
  deviceDownloadUrl?: string;
  /**
   * Whether a chat in the browser may have its computer tools run by the server, from the first step
   * to the last, so that closing the page does not stop the work. On unless
   * XIONGBAO_CHAT_SERVER_COMPUTER_TOOLS is `off` (期九·六; `off` stays one release as the way back). Even on, only a run that says so itself (a
   * `computerTools: "server"` in its forwardedProps) is taken over; every other run is left to the
   * browser, so a tool is never run twice. See `threads/chat-server-tools.ts`.
   */
  chatServerComputerTools: boolean;
  /**
   * Where the pages a Bot's employee made are served from, apart from the app and the API.
   * `port` is XIONGBAO_CONTENT_PORT (1024-65535, never the API's or the app's port) and `domain` is
   * XIONGBAO_CONTENT_DOMAIN (a bare host name; each site gets a subdomain of it). Neither set means
   * no separate content server. When both are set the mode is the domain's: `port` is kept only for
   * the log, and the domain decides how addresses are built.
   */
  content: { port?: number; domain?: string };
  /**
   * How long, in milliseconds, one "your turn ended while you were away" notice stands in for the
   * turns of the same conversation that end right after it (`threads/turn-notice.ts`). A minute unless
   * XIONGBAO_TURN_NOTICE_WINDOW_SECONDS says otherwise; `0` says every turn.
   */
  turnNoticeWindowMs: number;
  /**
   * How many group conversations one server process answers at the same time: 4 unless
   * XIONGBAO_GROUP_TURN_WORKERS says otherwise (1 to 16). One group is still answered one message at a
   * time, in order; this only keeps a slow turn in one group from holding up the others.
   */
  groupTurnWorkers: number;
  /**
   * Where the built app is, when this process serves it.
   *
   * Set in a container image that carries both. Unset in development, where Vite serves the app and
   * proxies the API here, so the server stays an API and nothing shadows a route.
   */
  appDistDir?: string;
  /**
   * The Bot computer. Absent means the feature is off and its routes are not mounted, rather than
   * mounted and failing: a capability that is not configured should be missing, not broken.
   */
  computer?: ComputerConfig;
  /**
   * Whether a tenant's model base URL may point at a private or loopback address over plain http
   * (audit defect #6): the same development-only `AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS` switch, read
   * on its own rather than through {@link computer}, so a laptop running a local model provider
   * (Ollama on the LAN, say) with no Bot computer configured still reaches it. Refused in production
   * like the switch itself.
   */
  modelEndpointsAllowPrivateHosts: boolean;
  /**
   * 本地学习（L1）：每人每天从自己的对话里提出技能草案，本人批准后才生效。默认开，
   * `XIONGBAO_LOCAL_LEARNING=off` 整个部署关掉（不扫描、设置页说明未开启）。
   */
  localLearning: boolean;
  /**
   * 对话侧栏的自动压缩：一轮开始前，上一轮已用 ≥ 上限 − 预留时先压缩再跑。默认开（期 1·1.4）；
   * `XIONGBAO_AUTO_COMPACTION=off` 关掉，原有的 `SIDEBAR_AUTO_COMPACTION=false`（或 `0`、`off`）也关。
   * 手动压缩和侧栏读取不受影响。
   */
  sidebarAutoCompaction: boolean;
  /**
   * Where a coworker's actions are carried out: this deployment's own container, or a machine the
   * tenant owns. `device` refuses when no machine is reachable rather than running the work here.
   */
  tenantRuntime: "cloud" | "device";
  /**
   * Why {@link tenantRuntime} is what it is, in words for the one start-up line that says so: named
   * by `TENANT_RUNTIME`, or the default for this `NODE_ENV`. An operator whose Bots suddenly ask
   * for a paired machine can read the reason off the boot log instead of the source.
   */
  tenantRuntimeReason: string;
  /** How far one Bot handing work to another may go. */
  handoff: HandoffCaps;
  /**
   * The secret a Bot presents when it calls a tool back through this server.
   *
   * A framework Bot runs its own tool loop, in its own process, which is what makes it a real
   * harness rather than a shape the browser drives. It still may not reach a vendor directly: it
   * calls here, and here is where the grant, the policy and the audit row are. This is what tells
   * that call apart from anybody else on the network.
   *
   * Absent means no Bot may call tools back, and a deployment that wanted them gets a refusal rather
   * than an open door.
   */
  agentToolToken?: string;
  /**
   * The secret the worker presents when it hands a routine run back to this server.
   *
   * Absent means the internal routines endpoint refuses everything, which is the correct state of a
   * deployment with no worker: the routines the server fires itself do not come in by that door, so it
   * should not stand open.
   */
  workerSharedSecret?: string;
  /**
   * Whether this server fires due routines itself (`routines/clock.ts`): on unless
   * `XIONGBAO_ROUTINE_SWEEP=off`. The Helm chart sets that, because its CronJob does the same pass.
   */
  routineSweep: boolean;
};

type Environment = Record<string, string | undefined>;

/**
 * The caps, read from the environment, refusing anything that is not a whole number at least zero.
 *
 * Refused rather than coerced. A cap is a safety number, and a deployment that typed `two` and got
 * the default would believe it had set one: the failure has to be at start-up where somebody is
 * looking, not at the first loop.
 */
function handoffCaps(environment: Environment): HandoffCaps {
  const read = (name: string, fallback: number): number => {
    const raw = optional(environment, name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`${name} must be a whole number of zero or more`);
    }
    return value;
  };
  return {
    // One level of delegation, which is what most systems allow before anybody asks for more.
    maxDepth: read("BOT_HANDOFF_MAX_DEPTH", 1),
    maxPerRun: read("BOT_HANDOFF_MAX_PER_RUN", 3),
  };
}

function required(environment: Environment, name: string): string {
  const value = environment[name]?.trim();
  if (!value) {
    throw new Error(`${name} must be configured`);
  }
  return value;
}

/**
 * 对话侧栏的自动压缩开不开（期 1·1.4）：默认开。`XIONGBAO_AUTO_COMPACTION=off` 是回退开关，压过别的；
 * 其次是原有的 `SIDEBAR_AUTO_COMPACTION`：`false`、`0`、`off`、`no` 关，`true`、`1` 开；没写或写了别的就是默认（开）。
 */
function autoCompactionEnabled(environment: Environment): boolean {
  if (
    optional(environment, "XIONGBAO_AUTO_COMPACTION")?.toLowerCase() === "off"
  )
    return false;
  const legacy = optional(
    environment,
    "SIDEBAR_AUTO_COMPACTION",
  )?.toLowerCase();
  return !["false", "0", "off", "no"].includes(legacy ?? "");
}

function optional(environment: Environment, name: string): string | undefined {
  return environment[name]?.trim() || undefined;
}

/**
 * `ARCADE_API_KEY` 与 `XIONGBAO_BROKER_PROVIDER`，只在设置了时出现在配置里，没设置的部署配置对象与以前一样。
 * `XIONGBAO_BROKER_PROVIDER` 只能是 composio 或 arcade，别的值让服务起不来。
 */
function brokerProviderConfig(environment: Environment): {
  arcadeApiKey?: string;
  brokerProvider?: BrokerProvider;
} {
  const arcadeApiKey = optional(environment, "ARCADE_API_KEY");
  const raw = optional(environment, "XIONGBAO_BROKER_PROVIDER");
  if (raw !== undefined && raw !== "composio" && raw !== "arcade") {
    throw new Error(
      `${envName("BROKER_PROVIDER")} 只能是 "composio" 或 "arcade"，现在是 "${raw}"。不设置时按配置了哪个 API key 来选。`,
    );
  }
  return {
    ...(arcadeApiKey ? { arcadeApiKey } : {}),
    ...(raw ? { brokerProvider: raw } : {}),
  };
}

/**
 * Whether this deployment says it is in production, which is what the two hard refusals turn on.
 *
 * ONE PLACE, BECAUSE THE TWO GATES DID NOT AGREE. Both refuse a local-only setting on a deployed
 * server — the example encryption key, and private-host browsing — and both compare `NODE_ENV`
 * against `"production"`. The private-hosts gate read it through `optional`, so the comparison
 * trimmed; the key gate compared `environment.NODE_ENV` raw.
 *
 * Both sides of that comparison come out of the same file. `NODE_ENV=production ` with a trailing
 * space — invisible in an env file, and preserved verbatim by Docker's `env_file` and by every
 * hosting dashboard with a text box — therefore tripped one refusal and slipped past the other. The
 * one it slipped past is the one that decides whether the credential vault may be encrypted with a
 * key printed in this repository.
 *
 * A helper rather than a second `optional` call, so the next gate that needs this question cannot
 * pick the wrong way to ask it.
 */
function isProduction(environment: Environment): boolean {
  return optional(environment, "NODE_ENV") === "production";
}

/**
 * The key in `.env.example`, which every clone of this repository starts with.
 *
 * It is a valid key, which is the whole problem: it is the right length and the right encoding, so
 * nothing about it fails a check. A deployment that never changed it encrypts its credential vault
 * with a key printed in a public repository, and looks exactly like one that did.
 */
const PLACEHOLDER_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

function keyEncryptionKey(environment: Environment): string {
  const value = required(environment, "KEY_ENCRYPTION_KEY");
  const decoded = Buffer.from(value, "base64");

  if (decoded.byteLength !== 32 || decoded.toString("base64") !== value) {
    throw new Error("KEY_ENCRYPTION_KEY must be a base64-encoded 32-byte key");
  }

  /**
   * Refused in production, warned everywhere else. The placeholder is convenient locally and public
   * in any deployment.
   */
  if (value === PLACEHOLDER_KEY) {
    if (isProduction(environment)) {
      throw new Error(
        "KEY_ENCRYPTION_KEY is still the example key from .env.example, which is public. Generate one with: openssl rand -base64 32",
      );
    }
    console.warn(
      "KEY_ENCRYPTION_KEY is the example key from .env.example, which is public. Fine locally. Generate a real one before deploying: openssl rand -base64 32",
    );
  }

  return value;
}

/**
 * SHA-256 of the worker secrets `scripts/start.sh` falls back to on a developer's machine: today's,
 * and the one it fell back to before v0.2.16, which is just as public and may still sit in an
 * environment somebody copied from a laptop.
 *
 * Those values are printed in this repository and its history, so a server that accepts one has a
 * door to `/internal/routines/run` anybody can open. Compared by digest, as the `PLACEHOLDER_KEY`
 * above is compared by value, only because the earlier literal spells a word this source
 * no longer does.
 */
const PUBLIC_WORKER_SECRET_SHA256 = new Set([
  "d208c76f99786658feed651c30f03e682966343029029c3aefe293061e3f1995",
  "ca6b3d72aae76178e9bfe1b82c3df887e856fc793eb4807064159a5ffe9f4472",
]);

/**
 * The worker's secret: refused in production when it is the public development default, warned
 * everywhere else, as `KEY_ENCRYPTION_KEY`'s placeholder is and as `checkDatabaseCredential` treats
 * the public database password. Absent stays absent: the endpoint then refuses everything.
 */
function workerSharedSecret(environment: Environment): string | undefined {
  const value = optional(environment, "WORKER_SHARED_SECRET");
  if (value === undefined) return undefined;
  const digest = createHash("sha256").update(value).digest("hex");
  if (PUBLIC_WORKER_SECRET_SHA256.has(digest)) {
    if (isProduction(environment)) {
      throw new Error(
        "WORKER_SHARED_SECRET is the public development default from scripts/start.sh; refusing to start in production. Generate one with: openssl rand -hex 32",
      );
    }
    console.warn(
      "WORKER_SHARED_SECRET is the public development default from scripts/start.sh. Fine locally. Set a random one before deploying: openssl rand -hex 32",
    );
  }
  return value;
}

/**
 * Say out loud, once at start-up, that `OPENAI_MODEL` is not a setting this deployment reads.
 *
 * The name is the obvious one — `OPENAI_API_KEY` and `OPENAI_BASE_URL` are both real — and the audit
 * watched an operator set it, see the first model call refused, and be told nothing, because the
 * variable is simply never read (`runtimeModelForEnvironment` in `copilot.ts` answers to `BOT_MODEL`).
 * The failure is invisible in both directions: the setting does nothing, and nothing says it did nothing.
 *
 * The sentence is a pointer, not a second implementation of the rule: which conditions make `BOT_MODEL`
 * take effect stays in the one place that decides it.
 */
function warnOnInertModelConfiguration(environment: Environment): void {
  const inert = optional(environment, "OPENAI_MODEL")?.trim();
  if (!inert) return;
  const chosen = optional(environment, "BOT_MODEL")?.trim();
  console.warn(
    `OPENAI_MODEL=${inert} is set, but nothing in this deployment reads OPENAI_MODEL — the model name comes from BOT_MODEL` +
      (chosen
        ? `, which is set to ${chosen} and wins.`
        : ` (unset, so the tenant package's model.yaml decides it) and only takes effect with OPENAI_BASE_URL pointing at your own gateway, or with BOT_PROVIDER set.`) +
      ` Remove OPENAI_MODEL or ignore it; either way it is not what a refusal like "unsupported model" is about.`,
  );
}

/**
 * Whether this deployment may run with no sign-in at all.
 *
 * {@link singleUserEnabled} answers whether somebody ASKED for it, and the flag is how they say so.
 * That design is deliberate and stays: `single-user.test.ts` pins it, and the boot comment in
 * `.github/workflows/ci.yml` says the same thing in the same words. This asks the second question
 * the flag cannot answer, which is not "is this production" but "can anybody else reach it".
 *
 * NOT `NODE_ENV`. It looks like the signal and is not one here: `Dockerfile` sets
 * `NODE_ENV=production` for every container and `xiongbao.commonEnv` sets it for every chart
 * install, including the local trial the chart's own `validation.yaml` offers. Gating on it would
 * refuse a mode the chart advertises and would fail the image-boot job in CI, which runs exactly
 * this combination on purpose.
 *
 * The chart already asks the right question twice, and this is the same question moved to where a
 * deployment that never goes near Helm is also asked it:
 *
 *   config.singleUser + a LoadBalancer with no source ranges -> refused
 *   config.singleUser + config.publicUrl                     -> refused
 *
 * So: one administrator and no sign-in is a thing you run where only you can reach it. A public
 * URL, or a trusted origin that is not loopback, says somebody else can. `.env.example` ships the
 * flag on so a clone runs, and README's "Deploy it" hands that same `.env` to `docker run`; what
 * separates those two is an address, which is what this reads.
 */
function singleUserAllowed(
  environment: Environment,
  hasProvider: boolean,
): boolean {
  if (!singleUserEnabled(environment, hasProvider)) return false;

  const reachable = [
    optional(environment, "XIONGBAO_PUBLIC_URL"),
    optional(environment, "XIONGBAO_APP_URL"),
    ...commaSeparated(environment, "TRUSTED_ORIGINS"),
  ].filter((value): value is string => value !== undefined);

  const published = reachable.filter((value) => reachOf(value) === "public");
  if (published.length > 0) {
    throw new Error(
      `${envName("SINGLE_USER")} admits every request as one administrator with no sign-in, so it cannot be combined with an address the public internet reaches: ${published.join(", ")}. Configure GOOGLE_OAUTH_*, MICROSOFT_OAUTH_*, OKTA_OAUTH_* or GITHUB_OAUTH_* with BETTER_AUTH_SECRET and BETTER_AUTH_URL, or serve it somewhere only you reach.`,
    );
  }

  /*
   * A private address is allowed and said out loud. index.ts already warns every boot that there is
   * no sign-in; what it cannot say, because it never reads an address, is that this one is carried
   * beyond the machine. Whoever is on that network is an administrator here.
   */
  const shared = reachable.filter((value) => reachOf(value) === "private");
  if (shared.length > 0) {
    console.warn(
      `${envName("SINGLE_USER")} admits every request as one administrator with no sign-in, and this deployment answers on an address beyond this machine: ${shared.join(", ")}. Anybody on that network is that administrator. Configure a sign-in provider before anybody else is on it.`,
    );
  }

  return true;
}

/**
 * Which requests single-user mode admits. See {@link SingleUserAccess}.
 *
 * WHERE THE SERVER RUNS IS SAID BY THE IMAGE, NOT GUESSED. `XIONGBAO_IN_CONTAINER=true` is set by both
 * images that run this server: `server/Dockerfile` (Compose and the chart) as an ENV, and the
 * one-container `Dockerfile` through its defaults file (`docker/defaults.env`, which the s6
 * env-defaults oneshot writes into every service's environment unless the deployment set the name
 * itself). So every container gets it without anybody writing it down, and every
 * other way of starting the server (XiongBao Desktop, `scripts/start.sh`, `bun run dev`) does not.
 * The default is the strict one: a server nobody said is in a container admits only this machine.
 * Inside a container that would refuse everybody, because the engine's proxy is the peer of every
 * request, which is the one place the flag is needed and the one place it is always present.
 */
function singleUserAccess(environment: Environment): SingleUserAccess {
  const inContainer = optional(environment, "XIONGBAO_IN_CONTAINER") === "true";
  const hosts = new Set<string>();
  for (const address of deploymentAddresses(environment)) {
    try {
      const { hostname } = new URL(address);
      if (hostname) hosts.add(hostname.toLowerCase().replace(/\.+$/, ""));
    } catch {
      // singleUserAllowed has already refused an address that does not parse.
    }
  }
  return {
    thisMachineOnly:
      !inContainer && addressesBeyondThisMachine(environment).length === 0,
    hosts: [...hosts],
  };
}

/**
 * The origins this deployment's own pages are served from. See {@link DeploymentConfig.browserOrigins}.
 *
 * In single-user mode the app's port as well, on all three loopback names, whatever else is configured,
 * because that is where XiongBao Desktop and `scripts/start.sh` open it, and on the host of every configured
 * address, because that is where another machine opens it once one is configured
 * (`XIONGBAO_PUBLIC_URL=http://192.168.1.10:3001` puts the app at `http://192.168.1.10:3010`). The app's
 * servers proxy API calls to this one, so the browser's `Origin` names the app's port and the request's
 * `Host` this server's, and the socket the app opens in development goes straight to this port from the
 * app's origin. Only that port on those hosts: another port, or another host, is still another site.
 */
function browserOrigins(
  environment: Environment,
  input: {
    publicUrl: string | undefined;
    appUrl: string | undefined;
    auth: AuthConfig | undefined;
    singleUser: boolean;
  },
): string[] {
  const appPort = listenPort(environment.APP_PORT, 3010);
  const port = appPort.ok ? appPort.port : 3010;
  const configured = [
    input.publicUrl,
    input.appUrl,
    input.auth?.baseUrl,
    ...commaSeparated(environment, "TRUSTED_ORIGINS"),
    ...(input.auth?.trustedOrigins ?? []),
  ].flatMap((value) => {
    if (!value) return [];
    try {
      const url = new URL(value);
      return url.origin === "null" ? [] : [url];
    } catch {
      // Not an origin anybody's browser could send.
      return [];
    }
  });
  const origins = new Set(configured.map((url) => url.origin));
  if (input.singleUser) {
    for (const host of [
      new URL("http://127.0.0.1"),
      new URL("http://localhost"),
      new URL("http://[::1]"),
      ...configured,
    ]) {
      const app = new URL(host.origin);
      app.port = String(port);
      origins.add(app.origin);
    }
  }
  return [...origins];
}

/**
 * How far an address reaches, which is the question `XIONGBAO_SINGLE_USER` actually turns on.
 *
 * Not two answers but three, because the middle one is most of the deployments this flag exists
 * for. "No sign-in, one administrator" is a thing people run on a home server at `192.168.1.10`,
 * over Tailscale at `100.something`, on a VPN, or at `xiongbao.local`. None of those is loopback and
 * none of them is a stranger's to reach, so refusing them would refuse the feature's own audience
 * while the operator's only recourse is to turn off the flag that describes what they are doing.
 *
 * A routable public address is the different thing, and it is the one that refuses.
 *
 * UNPARSEABLE COUNTS AS PUBLIC, and so does an unrecognised name. A value nobody could read is not
 * a value anybody checked, and the safe reading of "I cannot tell" is never "it is fine".
 */
type Reach = "loopback" | "private" | "public";

function reachOf(raw: string): Reach {
  let bare: string;
  try {
    bare = new URL(raw).hostname.toLowerCase();
  } catch {
    return "public";
  }
  bare = bare.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!bare) return "public";

  // The one definition the app's own servers use too, so the address that decides whether this mode is
  // allowed is the address that decides who it admits and where the app listens.
  if (isLoopbackHost(bare)) return "loopback";

  if (bare.includes(":")) {
    // fc00::/7 is the unique local range and fe80::/10 the link-local one. Both are unroutable on
    // the public internet, which is the only property being asked about here.
    return /^f[cd]/.test(bare) || /^fe[89ab]/.test(bare) ? "private" : "public";
  }

  const octets = bare.split(".");
  if (octets.length === 4 && octets.every((part) => /^\d{1,3}$/.test(part))) {
    const [a, b] = octets.map(Number) as [number, number, number, number];
    const privateV4 =
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      // 169.254/16 is link-local, and 100.64/10 is the carrier-grade NAT range Tailscale hands out.
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127);
    return privateV4 ? "private" : "public";
  }

  // A name rather than an address. `.local` is mDNS, `.internal` and `.home.arpa` are reserved for
  // exactly this, and a single label with no dot at all is a LAN name that no public resolver
  // answers. Anything else is a name somebody could look up.
  const privateName =
    !bare.includes(".") ||
    bare.endsWith(".local") ||
    bare.endsWith(".internal") ||
    bare.endsWith(".lan") ||
    bare.endsWith(".home.arpa");
  return privateName ? "private" : "public";
}

function url(environment: Environment, name: string): string | undefined {
  const value = optional(environment, name);
  if (!value) {
    return undefined;
  }

  try {
    new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  return value;
}

function optionalHttpUrl(
  environment: Environment,
  name: string,
): URL | undefined {
  const value = optional(environment, name);
  if (!value) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid HTTP(S) URL`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${name} must be a valid HTTP(S) URL`);
  }

  return parsed;
}

/** Present only when set, so a deployment without one has the configuration it always had. */
function deviceDownloadConfig(
  environment: Environment,
): Pick<DeploymentConfig, "deviceDownloadUrl"> {
  const url = optionalHttpUrl(environment, "XIONGBAO_DEVICE_DOWNLOAD_URL");
  return url ? { deviceDownloadUrl: url.toString() } : {};
}

/**
 * The Bot in the box, if this deployment has one.
 *
 * A URL with no token would send unauthenticated calls to a Bot that refuses them, so that half
 * alone refuses to start. A token with no URL is the leftover `scripts/start.sh` writes into
 * `.env`; it names nothing and is ignored, so a one-container image can boot from that file.
 */
function managedAgentConfig(
  environment: Environment,
): ManagedAgentConfig | undefined {
  const endpoint = optionalHttpUrl(environment, "MANAGED_AGENT_AG_UI_URL");
  // BYO writes a URL too, but does not run our image or hold our deployment token.
  const alsoRun = optional(environment, "PICKED_HARNESS_IMAGE")
    ? optionalHttpUrl(environment, "PICKED_HARNESS_URL")
    : undefined;
  const token = optional(environment, "MANAGED_AGENT_TOKEN");
  if (endpoint && !token) {
    throw new Error(
      "MANAGED_AGENT_TOKEN must be set when MANAGED_AGENT_AG_UI_URL is set",
    );
  }
  if (alsoRun && !token) {
    throw new Error(
      "MANAGED_AGENT_TOKEN must be set when an installed PICKED_HARNESS_URL is set",
    );
  }
  if ((!endpoint && !alsoRun) || !token) {
    return undefined;
  }
  /*
   * The harness somebody picked during setup is also an endpoint this deployment runs.
   *
   * It is a container this deployment started, on a port this deployment chose, holding the token
   * this deployment generated — the same relationship the Bot in the box has. It was not getting
   * the token because that was attached by matching one endpoint exactly, so the picked Bot was
   * registered, addressable, routed to, and answered every call with 401. Only visible by asking it
   * something in the window.
   */
  return {
    ...(endpoint ? { endpoint } : {}),
    token,
    ...(alsoRun ? { alsoRun } : {}),
  };
}

function oauthClient(
  environment: Environment,
  provider: "GOOGLE" | "MICROSOFT" | "OKTA" | "GITHUB",
): OAuthClient | undefined {
  const clientId = optional(environment, `${provider}_OAUTH_CLIENT_ID`);
  const clientSecret = optional(environment, `${provider}_OAUTH_CLIENT_SECRET`);

  // Both or neither. One alone is a half-configured sign-in that fails at the first attempt rather
  // than at start-up, which is the worst moment to discover it.
  if (Boolean(clientId) !== Boolean(clientSecret)) {
    throw new Error(
      `${provider}_OAUTH_CLIENT_ID and ${provider}_OAUTH_CLIENT_SECRET must be set together`,
    );
  }

  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

function githubAppConfig(
  environment: Environment,
): GithubAppConfig | undefined {
  const clientId = optional(environment, "GITHUB_APP_CLIENT_ID");
  const clientSecret = optional(environment, "GITHUB_APP_CLIENT_SECRET");

  // Both or neither. One alone is a half-configured sign-in that fails at the first attempt rather
  // than at start-up, which is the worst moment to discover it.
  if (Boolean(clientId) !== Boolean(clientSecret)) {
    throw new Error(
      "GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET must be set together",
    );
  }

  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

function commaSeparated(environment: Environment, name: string): string[] {
  return (optional(environment, name) ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

/**
 * Microsoft's three multi-tenant audiences, which name no directory.
 *
 * Anything else is a directory this deployment's administrators control, named by GUID or by a
 * verified domain. `organizations` matters as much as `common` here and is the one a hand-written
 * check forgets: Microsoft's own description is that it admits any work or school account in any
 * directory, so a domain allowlist is no more enforceable under it than under `common`.
 *
 * Compared folded, because these arrive from an environment variable and `Common` is the same
 * audience as `common` to Microsoft.
 */
const MULTI_TENANT_AUDIENCES = new Set([
  "common",
  "organizations",
  "consumers",
]);

export function namesNoDirectory(tenantId: string | undefined): boolean {
  return (
    tenantId !== undefined &&
    MULTI_TENANT_AUDIENCES.has(tenantId.trim().toLowerCase())
  );
}

/**
 * `SIGNUP_MODE`: closed unless somebody opens it. Unset is `invite`, so a server on the public internet
 * does not hand an account to whoever finds it, and a word that is neither refuses to start: a typo in
 * `invite` read as `open`, or the other way round, would only be noticed by the wrong person.
 */
function signUpMode(environment: Environment): SignUpMode {
  const value = optional(environment, "SIGNUP_MODE") ?? "invite";
  if (value === "invite" || value === "open") return value;
  throw new Error(
    `SIGNUP_MODE is "${value}". It must be "invite" (new accounts need an invitation) or "open" (anybody can register), or unset for "invite".`,
  );
}

/** `TRUSTED_PROXIES`. An entry that is no address would trust nobody and say nothing, so it does not start. */
function trustedProxies(environment: Environment): string[] {
  const named = commaSeparated(environment, "TRUSTED_PROXIES");
  const wrong = findInvalidTrustedProxies(named);
  if (wrong.length > 0)
    throw new Error(
      `TRUSTED_PROXIES names ${wrong.join(", ")}, which is not an IP address or a range. Write the address your reverse proxy connects from, such as 172.18.0.1 or 10.42.0.0/16.`,
    );
  return named;
}

/**
 * Sign-in, if this deployment has an identity provider to sign people in with.
 *
 * Any one of the three turns authentication on. More than one is allowed and is the normal shape
 * for a company mid-migration, where some people are on Entra and some are still on Okta.
 *
 * Every combination that cannot work refuses at start-up rather than at somebody's first attempt to
 * sign in, which is the worst moment to discover it: a provider with half its credentials, a
 * provider with no session secret to mint against, or a session secret configured with no provider
 * to use it.
 */
function authConfig(
  environment: Environment,
  google: OAuthClient | undefined,
): AuthConfig | undefined {
  const microsoft = microsoftAuth(environment);
  const okta = oktaAuth(environment);
  const github = oauthClient(environment, "GITHUB");

  const secret = optional(environment, "BETTER_AUTH_SECRET");
  const baseUrl = url(environment, "BETTER_AUTH_URL");

  if (!google && !microsoft && !okta && !github) {
    /*
     * Email and password is a door of its own, so this combination is now a whole configuration
     * rather than half of one (ticket 004: a person arrives with an address and a password, and
     * nobody registers an OAuth client first; who may register at all is SIGNUP_MODE's answer).
     *
     * The refusal stays for the half-written case, and for the same reason it was written: one of the
     * two set means somebody intended sign-in and stopped short, which would boot a deployment whose
     * sessions cannot be minted, or whose callbacks land nowhere.
     */
    if (Boolean(secret) !== Boolean(baseUrl)) {
      throw new Error(
        "BETTER_AUTH_SECRET and BETTER_AUTH_URL are the two halves of signing people in, and only one is set. Set both to serve sign-in over email and password, add GOOGLE_OAUTH_*, MICROSOFT_OAUTH_*, OKTA_OAUTH_* or GITHUB_OAUTH_* for a provider, or unset both.",
      );
    }
    // Neither set: nothing signs anybody in, which is the single-user path and its own refusal.
    if (!secret) return undefined;
  }
  if (!secret) {
    throw new Error("Sign-in requires BETTER_AUTH_SECRET");
  }
  if (secret.length < 32) {
    throw new Error("BETTER_AUTH_SECRET must be at least 32 characters");
  }
  if (!baseUrl) {
    throw new Error("Sign-in requires BETTER_AUTH_URL");
  }

  /*
   * Somebody has to be an administrator, and only this says who.
   *
   * The role is written from this list and there is no route anywhere that changes one, so a
   * deployment that configures sign-in without it admits everybody as a plain user, shows nobody
   * the admin screens, and offers no way to promote anyone. Refusing at start-up is the only cheap
   * moment to catch that; the expensive one is after the first person has signed in.
   */
  const initialAdminEmails = commaSeparated(
    environment,
    "INITIAL_ADMIN_EMAILS",
  );
  if (initialAdminEmails.length === 0) {
    throw new Error(
      "Sign-in requires INITIAL_ADMIN_EMAILS naming at least one administrator. Nothing else grants the role, and no screen can promote somebody once the deployment is running",
    );
  }

  /**
   * Who may sign in, as distinct from who is an administrator once they have.
   *
   * Normalised through the same function the matcher uses, so a rule cannot mean one thing when
   * written and another when matched.
   */
  const namedDomains = commaSeparated(
    environment,
    "SIGNIN_ALLOWED_EMAIL_DOMAINS",
  );
  const allowedEmailDomains = namedDomains
    .map(normalizeDomain)
    .filter((domain): domain is string => domain !== undefined);

  /*
   * A list that names nothing is not an empty list, and the difference is every sign-in.
   *
   * `commaSeparated` drops blank entries BEFORE this normalisation rather than after it, so `@`,
   * `.` and `@.` each survive it and then normalise to nothing. That leaves a non-empty list no
   * address can ever match, every visitor refused at the door, and nothing said at boot. The same
   * reasoning INITIAL_ADMIN_EMAILS gives three lines up applies: start-up is the cheap moment to
   * catch it, and somebody's sign-in is the expensive one.
   */
  if (namedDomains.length > 0 && allowedEmailDomains.length === 0) {
    throw new Error(
      "SIGNIN_ALLOWED_EMAIL_DOMAINS is set but names no domain, so every sign-in would be refused. Write it as example.com,example.co.uk",
    );
  }

  /*
   * A list this deployment cannot enforce is worse than no list.
   *
   * `common` is multi-tenant, and XiongBao never sets `requireEmailVerification` or reads
   * `users.emailVerified`, so the address a rule is applied to is one the signing-in tenant's own
   * administrator wrote. Anybody may create a tenant. So an allowlist under `common` refuses the
   * honest and admits the rest, while reading on the Boundaries page as though it were a control.
   *
   * Refused rather than warned BECAUSE the operator has said what they want: they named domains.
   * The warning below is for the deployment that has said nothing, where multi-tenant may well be
   * the intent.
   */
  if (allowedEmailDomains.length > 0 && namesNoDirectory(microsoft?.tenantId)) {
    throw new Error(
      `SIGNIN_ALLOWED_EMAIL_DOMAINS names domains, but MICROSOFT_OAUTH_TENANT_ID is \`${microsoft?.tenantId}\`, which names no directory and admits accounts from any of them: the address the list is checked against is one the signing-in tenant writes for itself, so the list cannot hold. Set your directory GUID.`,
    );
  }

  /*
   * Nothing at all deciding who may sign in, on a deployment that is deployed. A warning rather
   * than a refusal, because a genuinely multi-tenant deployment is a real thing; arriving there by
   * setting nothing is the case worth naming.
   */
  if (
    isProduction(environment) &&
    allowedEmailDomains.length === 0 &&
    namesNoDirectory(microsoft?.tenantId)
  ) {
    console.warn(
      "MICROSOFT_OAUTH_TENANT_ID is unset, so it is `common` and any Microsoft account may sign in, including personal ones, and SIGNIN_ALLOWED_EMAIL_DOMAINS names no domain either. Set your directory GUID, or name the domains you admit.",
    );
  }

  const proxies = trustedProxies(environment);

  return {
    baseUrl,
    secret,
    trustedOrigins: commaSeparated(environment, "TRUSTED_ORIGINS").length
      ? commaSeparated(environment, "TRUSTED_ORIGINS")
      : /*
         * All three spellings of the same place, because this is an allowlist of what a browser
         * sends and not an address anything dials. `localhost` alone refused a browser pointed at
         * `127.0.0.1:3010`, which is the address the rest of this deployment hands out.
         */
        ["http://127.0.0.1:3010", "http://[::1]:3010", "http://localhost:3010"],
    initialAdminEmails,
    signUp: signUpMode(environment),
    allowedEmailDomains,
    ...(proxies.length > 0 ? { trustedProxies: proxies } : {}),
    ...(google ? { google } : {}),
    ...(microsoft ? { microsoft } : {}),
    ...(okta ? { okta } : {}),
    ...(github ? { github } : {}),
  };
}

/**
 * Entra ID, and which directory it admits.
 *
 * `common` by default, matching Microsoft's own default, and said out loud in `.env.example` because
 * it admits personal Microsoft accounts as well as work ones. A company that means "our staff"
 * wants its directory GUID here.
 */
function microsoftAuth(
  environment: Environment,
): MicrosoftAuthConfig | undefined {
  const client = oauthClient(environment, "MICROSOFT");
  if (!client) return undefined;
  const apiScope =
    optional(environment, "MICROSOFT_OAUTH_API_SCOPE") ??
    `api://${client.clientId}/.default`;
  const oboResources = parseOboResources(
    commaSeparated(environment, "MICROSOFT_OAUTH_OBO_RESOURCES"),
    xiongBaoResources(client.clientId, apiScope),
  );
  return {
    ...client,
    tenantId: optional(environment, "MICROSOFT_OAUTH_TENANT_ID") ?? "common",
    apiScope,
    allowedClients: allowedEntraClients(environment, client.clientId),
    ...(oboResources.length > 0 ? { oboResources } : {}),
  };
}

/** An application (client) id as Entra writes it in a token's `azp`: a GUID. */
const ENTRA_CLIENT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The apps whose tokens XiongBao takes, from MICROSOFT_OAUTH_ALLOWED_CLIENTS.
 *
 * Refused at start-up when an entry is not a client id, because the likely mistake is pasting the
 * app's `api://` URI or its name, which no token's `azp` will ever equal: every app would then be
 * refused at the door with nothing said about why.
 */
function allowedEntraClients(
  environment: Environment,
  ownClientId: string,
): string[] {
  const named = commaSeparated(environment, "MICROSOFT_OAUTH_ALLOWED_CLIENTS");
  const wrong = named.find(
    (client) => !ENTRA_CLIENT_ID.test(client.toLowerCase()),
  );
  if (wrong !== undefined) {
    throw new Error(
      `MICROSOFT_OAUTH_ALLOWED_CLIENTS names \`${wrong}\`, which is not an application (client) id. Give each app's client id, a GUID from its app registration, separated by commas.`,
    );
  }
  /*
   * Never XiongBao itself (X6, review I-2). A token XiongBao mints on somebody's behalf names XiongBao
   * as `azp`; listed here, any server that ever received one could call back into XiongBao as that
   * person. XiongBao's own browser signs in with a session, so it never needs to be listed.
   */
  if (
    named.some(
      (client) => client.toLowerCase() === ownClientId.trim().toLowerCase(),
    )
  ) {
    throw new Error(
      `MICROSOFT_OAUTH_ALLOWED_CLIENTS 里有${productName()}自己的 client id（MICROSOFT_OAUTH_CLIENT_ID）。${productName()}代表某人换出来的 token 也带这个 azp，列进来就能被拿去冒充本人调用${productName()}。请去掉它：${productName()}自己的网页用会话登录，不需要列。`,
    );
  }
  return named.map((client) => client.toLowerCase());
}

/**
 * Okta, which is an OIDC provider rather than a named one.
 *
 * The issuer is what makes it a particular Okta rather than Okta in general, so it is required
 * alongside the credentials rather than defaulted to anything.
 */
function oktaAuth(
  environment: Environment,
): (OAuthClient & { issuer: string }) | undefined {
  const client = oauthClient(environment, "OKTA");
  const issuer = url(environment, "OKTA_OAUTH_ISSUER");
  if (!client) {
    if (issuer) {
      throw new Error(
        "OKTA_OAUTH_ISSUER is set but OKTA_OAUTH_CLIENT_ID and OKTA_OAUTH_CLIENT_SECRET are not",
      );
    }
    return undefined;
  }
  if (!issuer) {
    throw new Error(
      "Okta sign-in requires OKTA_OAUTH_ISSUER, such as https://example.okta.com/oauth2/default",
    );
  }
  return { ...client, issuer };
}

/**
 * `INTELLIGENCE_MODE`, checked rather than branched on.
 *
 * Absent or `local` is this deployment. `managed` — the word another kind of install would use — is
 * refused at boot with the reason, because falling back quietly would put a person's conversations in
 * the place they had just decided to leave, and there is no longer a place to put them.
 */
function rejectOtherModes(environment: Environment) {
  const named = optional(environment, "INTELLIGENCE_MODE")
    ?.trim()
    .toLowerCase();
  if (!named || named === "local") return;
  throw new Error(
    'INTELLIGENCE_MODE must be "local" or unset: this deployment keeps its threads in its own PostgreSQL, and the platform-hosted mode it replaced is not built here.',
  );
}

function runtimeCapabilities(environment: Environment): RuntimeCapabilities {
  rejectOtherModes(environment);
  return { mode: "local", durableHistory: true };
}

/**
 * `TENANT_RUNTIME`, with the two answers named so a typo cannot pick one of them for you.
 *
 * UNSET DEPENDS ON WHERE IT RUNS (F6). A deployed server — `NODE_ENV=production`, which the image
 * and the chart both set — defaults to `device`: the tenant's own machine is the product, and the
 * server-side computer (the supervisor chain, the embedded browser) is a development and demo
 * fallback. A laptop and the test suite keep `cloud`, so `bun run dev` with no runner paired still
 * walks the whole flow. `TENANT_RUNTIME=cloud` is still honoured in production, for a demo
 * deployment that wants the server's own computer.
 *
 * Through `isProduction`, so `NODE_ENV="production "` cannot land a deployed server on `cloud`.
 */
function tenantRuntime(
  environment: Environment,
): Pick<DeploymentConfig, "tenantRuntime" | "tenantRuntimeReason"> {
  const named = optional(environment, "TENANT_RUNTIME")?.trim().toLowerCase();
  if (named === "cloud" || named === "device") {
    return {
      tenantRuntime: named,
      tenantRuntimeReason: `TENANT_RUNTIME=${named}`,
    };
  }
  if (named) {
    throw new Error(
      `TENANT_RUNTIME must be "cloud" or "device". Received "${named}".`,
    );
  }
  return isProduction(environment)
    ? {
        tenantRuntime: "device",
        tenantRuntimeReason:
          "TENANT_RUNTIME is unset and NODE_ENV=production; set TENANT_RUNTIME=cloud to use this deployment's own computer",
      }
    : {
        tenantRuntime: "cloud",
        tenantRuntimeReason: "TENANT_RUNTIME is unset outside production",
      };
}

/**
 * Whether a Bot may reach addresses inside this deployment's own network.
 *
 * Off unless asked for, and the asking is only allowed on a laptop. The switch exists so that a
 * local deployment can browse the services running beside it; what it turns off is not one rule but
 * the whole private-address floor, in navigation and in the endpoint a Bot may be registered
 * against, so with it on a signed-in person can point a Bot at a link-local address.
 *
 * Refused in production for the reason the example encryption key is: the way a deployment ends up
 * with it is not forgetting to set something, it is copying `.env.example`, which shipped it on. The
 * cloud metadata addresses are refused underneath this either way — see `computer/target.ts` — but
 * that floor is the last one, not the only one worth keeping.
 */
/**
 * The private addresses this deployment will let an agent be registered at.
 *
 * A comma-separated list of hosts, each optionally with a port: `agents.internal`,
 * `10.0.0.42:9000`. Matching is exact, so a name with a port pins that port and a name without one
 * covers any port on that host. No suffixes and no wildcards, because a pattern that widens by
 * accident is the usual way a host check fails, and naming three addresses is not onerous.
 *
 * A scheme or a path is a mistake worth catching here rather than at the first registration that
 * silently never matches, so both are refused with the offending entry named.
 */
function agentEndpointAllowedHosts(
  environment: NodeJS.ProcessEnv,
): ReadonlySet<string> {
  const named = commaSeparated(environment, "AGENT_ENDPOINT_ALLOWED_HOSTS");
  const hosts = new Set<string>();
  for (const entry of named) {
    const host = entry.trim().toLowerCase();
    if (!host) continue;
    if (host.includes("/") || host.includes("://")) {
      throw new Error(
        `AGENT_ENDPOINT_ALLOWED_HOSTS entry "${entry}" must be a host, optionally with a port, and not a URL.`,
      );
    }
    if (host.includes("*")) {
      throw new Error(
        `AGENT_ENDPOINT_ALLOWED_HOSTS entry "${entry}" must name one host. Patterns are not accepted: list each address instead.`,
      );
    }
    hosts.add(normalizeAllowedHost(entry, host));
  }
  return hosts;
}

/**
 * `XIONGBAO_THIS_MACHINE_HOST`, as one host name. See {@link DeploymentConfig.thisMachineHost}.
 *
 * A scheme, port or path is refused at boot, naming the value, rather than producing addresses that
 * silently never connect.
 */
function thisMachineHost(environment: NodeJS.ProcessEnv): {
  thisMachineHost?: string;
} {
  const host = optional(environment, "XIONGBAO_THIS_MACHINE_HOST")
    ?.trim()
    .toLowerCase();
  if (!host) return {};
  if (!/^[a-z0-9.-]+$/.test(host)) {
    throw new Error(
      `${envName("THIS_MACHINE_HOST")} "${host}" must be a host name, without a scheme, port or path.`,
    );
  }
  return { thisMachineHost: host };
}

/**
 * An IPv6 entry, spelled the way the endpoint check will see it.
 *
 * `namedAsAllowed` compares against `URL.hostname`, which the parser canonicalises: compressed,
 * lower-case, in brackets. An entry kept as written matched only when the operator happened to
 * write it that way, so `[0:0:0:0:0:0:0:1]:8443` was a line that silently never matched, which is
 * the failure the URL and wildcard refusals above exist to prevent. Stripping the brackets instead
 * folded two different names into one: `[::1]:8443`, an address and a port, and `[::1:8443]`, an
 * address, both became `::1:8443`, so naming either admitted the other.
 *
 * The address goes through the URL parser rather than a hand-written normaliser, so the spelling
 * here is the parser's own and cannot drift from it. The port is kept as written, since the parser
 * drops a scheme's default port and an operator who wrote `:80` meant that port. A bracketed entry
 * the parser refuses is not an address, and is refused the way a URL is: at boot, naming the entry.
 */
function normalizeAllowedHost(entry: string, host: string): string {
  if (!host.startsWith("[")) return host;
  const close = host.indexOf("]");
  const address = close === -1 ? host : host.slice(0, close + 1);
  const port = close === -1 ? "" : host.slice(close + 1);
  const refusal = () =>
    new Error(
      `AGENT_ENDPOINT_ALLOWED_HOSTS entry "${entry}" must be a host, optionally with a port, and not a URL.`,
    );
  if (port && !/^:\d{1,5}$/.test(port)) throw refusal();
  let hostname: string;
  try {
    hostname = new URL(`http://${address}`).hostname;
  } catch {
    throw refusal();
  }
  return `${hostname}${port}`;
}

function privateHostsAllowed(environment: Environment): boolean {
  if (optional(environment, "AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS") !== "true") {
    return false;
  }

  // Through `isProduction`, so the comparison trims. Read raw, `NODE_ENV="production "` out of an
  // env file would slip past a gate that the switch beside it, which does trim, would still trip.
  if (isProduction(environment)) {
    throw new Error(
      "AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS=true is for local development only: it lets a Bot reach this deployment's own network. Remove it from this deployment's environment.",
    );
  }
  console.warn(
    "AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS=true lets a Bot reach this machine's own services. Fine locally, and for local development only. Remove it before deploying.",
  );

  return true;
}

/**
 * A duration a person would write, as milliseconds.
 *
 * `30m` rather than `1800000`, because this one is read and edited by whoever is deciding how long a
 * computer may sit idle, and a wrong number of zeroes there is either a computer that never sleeps
 * or one that vanishes mid-task. Plain digits are still milliseconds, so anything already set keeps
 * its meaning.
 */
export function durationMs(value: string): number {
  const match = /^(\d+)\s*(ms|s|m|h)?$/i.exec(value.trim());
  if (!match) {
    throw new Error(
      `"${value}" is not a duration. Write it as 30s, 30m, 2h, or a plain number of milliseconds.`,
    );
  }
  const amount = Number(match[1]);
  switch (match[2]?.toLowerCase()) {
    case "h":
      return amount * 3_600_000;
    case "m":
      return amount * 60_000;
    case "s":
      return amount * 1_000;
    default:
      return amount;
  }
}

function computerConfig(environment: Environment): ComputerConfig | undefined {
  const supervisorAddress = optional(environment, "COMPUTER_SUPERVISOR_URL");
  const sharedAddress = optional(environment, "AGENT_COMPUTER_URL");
  const sandboxNamespace = optional(environment, "COMPUTER_SANDBOX_NAMESPACE");
  if (!supervisorAddress && !sharedAddress && !sandboxNamespace) {
    return undefined;
  }

  /*
   * The secret the computers require. Without it every call to a computer is refused, and that is the
   * intended failure: `agent-computer` drives a browser holding real logins and must not answer
   * unauthenticated callers that can reach its port.
   */
  const computerToken = optional(environment, "COMPUTER_TOKEN");

  const allowPrivateHosts = privateHostsAllowed(environment);
  const policy = actionPolicy(environment);

  /*
   * Checked before the other two, because a deployment that named a namespace means the cluster to
   * make the computers, and a stray `AGENT_COMPUTER_URL` left in an environment would otherwise
   * quietly put every Bot back on one shared browser.
   */
  if (sandboxNamespace) {
    return {
      provider: "sandbox",
      namespace: sandboxNamespace,
      idleAfterMs: durationMs(
        optional(environment, "COMPUTER_SANDBOX_IDLE_AFTER") ?? "30m",
      ),
      templateFile:
        optional(environment, "COMPUTER_SANDBOX_TEMPLATE_FILE") ??
        "/etc/xiongbao-sandbox/sandbox-template.json",
      allowPrivateHosts,
      ...(computerToken ? { token: computerToken } : {}),
      ...(policy ? { policy } : {}),
    };
  }

  const supervisorUrl = url(environment, "COMPUTER_SUPERVISOR_URL");
  if (supervisorUrl) {
    const supervisorToken = optional(environment, "SUPERVISOR_TOKEN");
    return {
      provider: "docker",
      baseUrl: supervisorUrl,
      allowPrivateHosts,
      ...(supervisorToken ? { supervisorToken } : {}),
      ...(computerToken ? { token: computerToken } : {}),
      ...(policy ? { policy } : {}),
    };
  }

  const baseUrl = url(environment, "AGENT_COMPUTER_URL");
  if (!baseUrl) {
    return undefined;
  }

  return {
    provider: "shared",
    baseUrl,
    allowPrivateHosts,
    ...(computerToken ? { token: computerToken } : {}),
    ...(policy ? { policy } : {}),
  };
}

/**
 * The action policy, as JSON in one variable.
 *
 * Refuses to start on malformed JSON or a policy of the wrong shape, rather than falling back to the
 * default. An operator who wrote a rule and mistyped it would otherwise get a running deployment that
 * silently permits what they had just tried to forbid, and no indication that anything was wrong.
 * Configuration the product cannot honour belongs at the boot boundary; see the note at the top.
 */
function actionPolicy(environment: Environment): ActionPolicy | undefined {
  const raw = optional(environment, "AGENT_COMPUTER_POLICY");
  if (!raw) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("AGENT_COMPUTER_POLICY must be valid JSON");
  }

  const result = parseActionPolicy(parsed);
  if (!result.ok) {
    throw new Error(`AGENT_COMPUTER_POLICY is invalid: ${result.error}`);
  }
  return result.policy;
}

/**
 * How long silence on a Bot's stream is allowed to last.
 *
 * Refuses to start on anything that is not a whole number of milliseconds, rather than falling back
 * to the default. Same reasoning as the action policy above it: an operator who meant to write a
 * two-minute timeout and typed something else would otherwise get a running deployment with a
 * silently different boundary, and no indication that anything was wrong.
 *
 * Zero is a legitimate value and means off. It is not the same as a malformed one.
 */
function accessibilityEnabled(environment: Environment): boolean {
  const off = optional(environment, "XIONGBAO_ACCESSIBILITY_DISABLED");
  return off !== "true" && off !== "1";
}

/**
 * Whether a Bot may draw an interface it wrote itself.
 *
 * Default-on, matching the product capability the browser can already render. Operators who cannot
 * allow generated interfaces can explicitly opt out. `false` is the documented spelling and `0` is
 * accepted alongside it as the conventional off value used by environment-driven switches.
 *
 * Anything else leaves the capability on. A typo should not silently become an opt-out, and the
 * capability must stay consistent between runtime and browser projection.
 *
 * The answer has to reach the browser as well as the runtime, which is why it ends up on
 * /api/capabilities rather than staying server-side. Enabling only the runtime half would leave the
 * browser never offering the tool; enabling only the browser half would have a Bot generate a whole
 * interface that nothing renders. See DeploymentConfig.generativeUi.
 */
function generativeUiEnabled(environment: Environment): boolean {
  const value = optional(environment, "XIONGBAO_GENERATIVE_UI");
  return value !== "false" && value !== "0";
}

/**
 * XIONGBAO_GROUP_TURN_WORKERS: a whole number from 1 to 16. Refused rather than coerced, so a typo does
 * not quietly leave every group waiting behind one slow turn, or open a hundred model calls at once.
 */
function groupTurnWorkers(environment: Environment): number {
  const name = "XIONGBAO_GROUP_TURN_WORKERS";
  const value = optional(environment, name);
  if (value === undefined) return 4;
  const count = Number(value);
  if (!/^\d+$/.test(value) || count < 1 || count > 16)
    throw new Error(`${name} must be a whole number from 1 to 16`);
  return count;
}

/**
 * XIONGBAO_TURN_NOTICE_WINDOW_SECONDS: a whole number of seconds, 0 to a day. Refused rather than
 * coerced, so a typo does not quietly turn the merging off or make it swallow a day of notices.
 */
function turnNoticeWindowMs(environment: Environment): number {
  const name = "XIONGBAO_TURN_NOTICE_WINDOW_SECONDS";
  const value = optional(environment, name);
  if (value === undefined) return 60_000;
  const seconds = Number(value);
  if (
    !/^\d+$/.test(value) ||
    !Number.isSafeInteger(seconds) ||
    seconds > 86_400
  )
    throw new Error(`${name} must be a whole number of seconds, 0 to 86400`);
  return seconds * 1000;
}

/**
 * Whether a browser chat's computer tools may be run by the server: `on` or `off`, on when unset
 * (期九·六, after the DeepSeek evaluation in docs/acceptance/2026-11-19-background-runs.md).
 * Refused rather than coerced, like the other switches that decide who does a thing: a typo that
 * quietly stayed off would leave an operator believing closed pages no longer stop the work.
 */
function chatServerComputerToolsEnabled(environment: Environment): boolean {
  const name = "XIONGBAO_CHAT_SERVER_COMPUTER_TOOLS";
  const value = optional(environment, name)?.toLowerCase();
  if (value === undefined || value === "on") return true;
  if (value === "off") return false;
  throw new Error(`${name} must be "on" or "off"`);
}

/**
 * XIONGBAO_ROUTINE_SWEEP: `on` or `off`, on when unset. Refused rather than coerced: a typo that quietly
 * meant off would leave every routine with a next run time and none of them run.
 */
function routineSweepEnabled(environment: Environment): boolean {
  const name = "XIONGBAO_ROUTINE_SWEEP";
  const value = optional(environment, name)?.toLowerCase();
  if (value === undefined || value === "on") return true;
  if (value === "off") return false;
  throw new Error(`${name} must be "on" or "off"`);
}

/**
 * The content origin settings. Refused rather than coerced, like the switches around it: a port that
 * quietly collided with the API's, or a domain with a scheme on it, would fail far from where it was
 * written.
 */
function contentConfig(
  environment: Environment,
  /** The addresses the application itself is reached at (public, app and trusted origins). */
  appAddresses: readonly (string | undefined)[] = [],
): {
  port?: number;
  domain?: string;
} {
  const portName = "XIONGBAO_CONTENT_PORT";
  const domainName = "XIONGBAO_CONTENT_DOMAIN";
  const content: { port?: number; domain?: string } = {};
  const rawPort = optional(environment, portName);
  if (rawPort !== undefined) {
    const port = /^\d+$/.test(rawPort) ? Number(rawPort) : Number.NaN;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error(
        `${portName} must be a whole number between 1024 and 65535`,
      );
    }
    const appPort = listenPort(environment.APP_PORT, 3010);
    const taken = [serverPort(environment), appPort.ok ? appPort.port : 3010];
    if (taken.includes(port)) {
      throw new Error(
        `${portName} (${port}) is already the port of the API or the app: pick another`,
      );
    }
    content.port = port;
  }
  const domain = optional(environment, domainName);
  if (domain !== undefined) {
    const labels = domain.split(".");
    const wellFormed =
      domain.length <= 253 &&
      labels.every(
        (label) =>
          /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label) && label.length <= 63,
      );
    if (!wellFormed) {
      throw new Error(
        `${domainName} must be a bare host name (lowercase letters, digits, "-" and "."; labels up to 63 characters, 253 in all), without a scheme, port, path or wildcard`,
      );
    }
    // A name ending in digits only is an IPv4 address (or looks like one): sites are subdomains of
    // this name, which an address cannot have.
    if (/^\d+$/.test(labels[labels.length - 1] as string)) {
      throw new Error(
        `${domainName} cannot be an IP address; to reach content by IP use ${portName} instead`,
      );
    }
    /*
     * Every name under the content domain is answered by the content server and never by the app
     * (http-server.ts). A domain that is, or is above, the app's own host would take the app away.
     */
    // A single label (`localhost`) is local development, where the app and the content names share it.
    for (const address of domain.includes(".") ? appAddresses : []) {
      if (!address) continue;
      let host: string;
      try {
        host = new URL(address).hostname.toLowerCase().replace(/\.+$/, "");
      } catch {
        continue;
      }
      if (host === domain || host.endsWith(`.${domain}`)) {
        throw new Error(
          `${domainName} (${domain}) is, or is above, the host of the application (${host}); every name under it is served as content, so the application would become unreachable: pick a domain of its own, such as apps.<your domain>`,
        );
      }
    }
    content.domain = domain;
  }
  return content;
}

/** The opposite rule from generated interfaces: off unless explicitly "true". */
function selfHostBannerEnabled(environment: Environment): boolean {
  return optional(environment, "XIONGBAO_SELF_HOST_BANNER") === "true";
}

/**
 * How long the audit trail is kept.
 *
 * Refused rather than coerced, like everything else here. "We accepted your retention policy but not
 * the one you wrote" is a bad answer about a control an auditor will ask to see, and a typo that
 * silently became 0 would delete the trail rather than keep it.
 */
function auditRetentionDays(environment: Environment): number | undefined {
  const raw = optional(environment, "AUDIT_RETENTION_DAYS");
  if (!raw) return undefined;

  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1) {
    throw new Error(
      "AUDIT_RETENTION_DAYS must be a whole number of days, at least 1. Leave it unset to keep the audit trail forever.",
    );
  }
  return days;
}

function agentStallTimeoutMs(environment: Environment): number {
  const raw = optional(environment, "AGENT_STALL_TIMEOUT_MS");
  if (!raw) {
    return 0;
  }

  const milliseconds = Number(raw);
  if (!Number.isInteger(milliseconds) || milliseconds < 0) {
    throw new Error(
      "AGENT_STALL_TIMEOUT_MS must be a whole number of milliseconds, or 0 to switch the watchdog off",
    );
  }
  return milliseconds;
}

/** Where the API listens when nothing says otherwise: what `.env.example` and the image ship. */
const DEFAULT_PORT = 3001;

/**
 * The port the API listens on, from either of its two names.
 *
 * `PORT` and `SERVER_PORT` name one number: either moves the server, and two that disagree are
 * refused at boot rather than half-applied. Read through `optional` like every other setting here,
 * and that is the point. An unset variable declared in a compose file, or left as `PORT=` in a
 * `.env`, arrives as an empty string rather than as absent, so `process.env.PORT ??
 * process.env.SERVER_PORT` never fell through to the second name, and `Number.parseInt("")` is
 * `NaN`. Given `NaN`, `Bun.serve` binds an ephemeral port: the server came up somewhere nobody had
 * asked for, `SERVER_PORT` ignored, and the script polling it reported a server that never
 * started — the failure this check set out to remove, back through the other name.
 *
 * A value that is not a whole port number is refused for the reason the caps above are: `30o1`
 * used to start the server on port 30, and a typo has to fail where somebody is looking.
 */
function serverPort(environment: Environment): number {
  const read = (name: string): number | undefined => {
    const raw = optional(environment, name);
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new Error(`${name} must be a whole number between 1 and 65535`);
    }
    return value;
  };
  const port = read("PORT");
  const serverPort = read("SERVER_PORT");
  if (port !== undefined && serverPort !== undefined && port !== serverPort) {
    throw new Error(
      `PORT (${port}) and SERVER_PORT (${serverPort}) disagree: set one or set both to the same value`,
    );
  }
  return port ?? serverPort ?? DEFAULT_PORT;
}

/** Where people open the app in a browser, which a link sent to one of them has to lead to. */
export function appUrlFrom(
  environment: Record<string, string | undefined>,
  authBaseUrl: string | undefined,
): string | undefined {
  return (
    optional(environment, "XIONGBAO_APP_URL") ??
    commaSeparated(environment, "TRUSTED_ORIGINS")[0] ??
    optional(environment, "XIONGBAO_PUBLIC_URL") ??
    authBaseUrl
  )?.replace(/\/+$/, "");
}

export function loadConfig(
  environment: Environment = process.env,
): DeploymentConfig {
  const google = oauthClient(environment, "GOOGLE");
  const auth = authConfig(environment, google);
  const organizationAuthValue = optional(
    environment,
    "XIONGBAO_ORGANIZATION_AUTH_URL",
  );
  const organizationAuthUrl = organizationAuthValue
    ? organizationAuthority(organizationAuthValue)
    : undefined;
  const managedAgent = managedAgentConfig(environment);
  const githubApp = githubAppConfig(environment);
  const publicUrl = (
    optional(environment, "XIONGBAO_PUBLIC_URL") ?? auth?.baseUrl
  )?.replace(/\/+$/, "");
  // GitHub sends people back to this address after they approve. Without it linking is silently
  // switched off, so say so at start-up instead.
  if (githubApp && !publicUrl) {
    throw new Error(
      `GITHUB_APP_CLIENT_ID needs ${envName("PUBLIC_URL")} (or BETTER_AUTH_URL) so GitHub can send people back to this server.`,
    );
  }
  const workerSecret = workerSharedSecret(environment);
  warnOnInertModelConfiguration(environment);
  const deploymentKey = keyEncryptionKey(environment);
  const webBotAuth = webBotAuthFromEnv(environment, {
    publicUrl,
    keyEncryptionKey: deploymentKey,
  });
  const appUrl = appUrlFrom(environment, auth?.baseUrl);

  const edition = parseEdition(optional(environment, "XIONGBAO_EDITION"));

  const xiongbaoAccount = xiongbaoAccountConfig(environment);
  const phoneTasks = phoneTasksConfig(environment);
  // 熊宝账号的会话由本站自己发，所以本站得自己管登录。
  if (xiongbaoAccount && (!auth || organizationAuthUrl))
    throw new Error(
      `${envName("ACCOUNT_URL")} needs this deployment to run its own sign-in: set BETTER_AUTH_URL and BETTER_AUTH_SECRET, and leave ${envName("ORGANIZATION_AUTH_URL")} unset.`,
    );
  if (phoneTasks && !xiongbaoAccount)
    throw new Error(
      `PHONE_MCP_KEY needs ${envName("ACCOUNT_URL")} and ${envName("ACCOUNT_SERVICE_KEY")}: phone tasks belong to a XiongBao account.`,
    );

  // Built first and checked after, so every refusal the team edition gives keeps its order.
  const loaded = {
    port: serverPort(environment),
    transcription: transcriptionConfig(environment),
    voice: voiceConfig(environment),
    databaseUrl: required(environment, "DATABASE_URL"),
    roleWriterDatabaseUrl: optional(environment, "ROLE_WRITER_DATABASE_URL"),
    keyEncryptionKey: deploymentKey,
    ...(webBotAuth ? { webBotAuth } : {}),
    ...(xiongbaoAccount ? { xiongbaoAccount } : {}),
    ...(phoneTasks ? { phoneTasks } : {}),
    ...(managedAgent ? { managedAgent } : {}),
    ...(githubApp ? { githubApp } : {}),
    agentEndpointAllowedHosts: agentEndpointAllowedHosts(environment),
    ...thisMachineHost(environment),
    deploymentId: optional(environment, "DEPLOYMENT_ID"),
    ...(optional(environment, "XIONGBAO_BUILD_VERSION")
      ? { version: optional(environment, "XIONGBAO_BUILD_VERSION") as string }
      : {}),
    composioApiKey: optional(environment, "COMPOSIO_API_KEY"),
    ...brokerProviderConfig(environment),
    publicUrl,
    appUrl,
    tenantPackageDirectory:
      optional(environment, "TENANT_PACKAGE_DIR") ?? "../examples/xiongbao",
    runtime: runtimeCapabilities(environment),
    memoryDefaults: {
      sources: switchedOn(environment, "XIONGBAO_MEMORY_SOURCE_DEFAULTS"),
      // Off unless asked for: a Bot offers a check-in in the conversation instead (`offer_check_in`).
      research: ["true", "1"].includes(
        optional(environment, "XIONGBAO_PROACTIVE_DEFAULTS") ?? "",
      ),
    },
    agentStallTimeoutMs: agentStallTimeoutMs(environment),
    auditRetentionDays: auditRetentionDays(environment),
    oauth: { google },
    auth,
    ...(organizationAuthUrl ? { organizationAuthUrl } : {}),
    /*
     * The authority short-circuits this, and that ordering is load-bearing: a white-label
     * deployment naming an external authority lets it win, and `singleUserAllowed` is never
     * reached and so cannot refuse a combination that already resolves.
     */
    singleUser:
      !organizationAuthUrl &&
      /*
       * Whether ANY door signs people in, which is no longer the same question as whether an OAuth
       * client is configured: a deployment with only `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` signs
       * people in over email and password (see `authConfig`). Asking `configuredAuthProviders` here
       * would read that deployment as having no sign-in at all and hand every visitor the dev actor,
       * which is the one thing this flag must never do next to a real session.
       */
      singleUserAllowed(environment, auth !== undefined),
    edition,
    accessibility: accessibilityEnabled(environment),
    generativeUi: generativeUiEnabled(environment),
    selfHostBanner: selfHostBannerEnabled(environment),
    ...deviceDownloadConfig(environment),
    chatServerComputerTools: chatServerComputerToolsEnabled(environment),
    content: contentConfig(environment, [
      publicUrl,
      appUrl,
      ...commaSeparated(environment, "TRUSTED_ORIGINS"),
    ]),
    turnNoticeWindowMs: turnNoticeWindowMs(environment),
    groupTurnWorkers: groupTurnWorkers(environment),
    ...(optional(environment, "APP_DIST_DIR")
      ? { appDistDir: optional(environment, "APP_DIST_DIR") as string }
      : {}),
    computer: computerConfig(environment),
    modelEndpointsAllowPrivateHosts: privateHostsAllowed(environment),
    localLearning:
      optional(environment, "XIONGBAO_LOCAL_LEARNING")?.toLowerCase() !== "off",
    sidebarAutoCompaction: autoCompactionEnabled(environment),
    /*
     * Where a coworker's actions are carried out (ticket 017). `cloud` is the deployment's own
     * container, which is what a development machine runs. `device` sends them to the tenant's
     * paired machine, and refuses when none is reachable — a deployment that says "my machine" does
     * not silently do the work somewhere else. Unset, production gets `device` and everything else
     * `cloud` (F6, see `tenantRuntime`).
     *
     * Anything that is neither is refused rather than fallen back to. This is the one switch where a
     * typo decides whose computer a Bot acts on, and a silent `cloud` answer would run it here while
     * the operator believed it was running on theirs.
     */
    ...tenantRuntime(environment),
    handoff: handoffCaps(environment),
    ...(optional(environment, "AGENT_TOOL_TOKEN")
      ? { agentToolToken: optional(environment, "AGENT_TOOL_TOKEN") as string }
      : {}),
    ...(workerSecret ? { workerSharedSecret: workerSecret } : {}),
    routineSweep: routineSweepEnabled(environment),
  };
  // Read once the rest has been, so a deployment missing something more basic is told that first.
  const config: DeploymentConfig = {
    ...loaded,
    ...(loaded.singleUser
      ? { singleUserAccess: singleUserAccess(environment) }
      : {}),
    browserOrigins: browserOrigins(environment, {
      publicUrl,
      appUrl,
      auth,
      singleUser: loaded.singleUser,
    }),
  };
  if (edition === "personal") personalEditionRequirements(environment, config);
  return config;
}

const PROVIDER_VARIABLE: Record<AuthProviderId, string> = {
  google: "GOOGLE_OAUTH_CLIENT_ID",
  microsoft: "MICROSOFT_OAUTH_CLIENT_ID",
  okta: "OKTA_OAUTH_CLIENT_ID",
  github: "GITHUB_OAUTH_CLIENT_ID",
};

/**
 * What the personal edition is: one person, nobody signing in, one computer.
 *
 * Checked in this order so the sentence names the variable somebody actually has to change. A team
 * deployment's `.env` copied across carries a provider, and that would otherwise read as "single-user
 * mode is off", which is true and not the fix.
 */
function personalEditionRequirements(
  environment: Environment,
  resolved: Pick<
    DeploymentConfig,
    "auth" | "organizationAuthUrl" | "singleUser" | "computer"
  >,
): void {
  const providers = configuredAuthProviders(resolved.auth);
  if (providers.length > 0) {
    throw new Error(
      `${envName("EDITION")}=personal has nobody signing in, so remove ${providers.map((provider) => PROVIDER_VARIABLE[provider]).join(", ")} and the rest of that provider's settings.`,
    );
  }
  if (resolved.organizationAuthUrl) {
    throw new Error(
      `${envName("EDITION")}=personal has nobody signing in, so remove ${envName("ORGANIZATION_AUTH_URL")}.`,
    );
  }
  if (!resolved.singleUser) {
    throw new Error(
      `${envName("EDITION")}=personal needs ${envName("SINGLE_USER")}=true.`,
    );
  }
  if (resolved.computer?.provider === "shared") return;
  const named = optional(environment, "COMPUTER_SANDBOX_NAMESPACE")
    ? "COMPUTER_SANDBOX_NAMESPACE"
    : optional(environment, "COMPUTER_SUPERVISOR_URL")
      ? "COMPUTER_SUPERVISOR_URL"
      : undefined;
  throw new Error(
    named
      ? `${envName("EDITION")}=personal runs one computer, so remove ${named} and set AGENT_COMPUTER_URL instead.`
      : `${envName("EDITION")}=personal runs one computer. Set AGENT_COMPUTER_URL to its address.`,
  );
}

/** On unless the variable is "false" or "0", the rule every default-on switch here follows. */
function switchedOn(environment: Environment, name: string): boolean {
  const value = optional(environment, name);
  return value !== "false" && value !== "0";
}
