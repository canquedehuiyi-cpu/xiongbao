import { createHash } from "node:crypto";
import {
  DESKTOP_REF,
  DESKTOP_SNAPSHOT_ID,
  DESKTOP_WINDOW_ID,
} from "@xiongbao/shared/desktop-control";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import { downloadHeaders, inlineHeaders } from "../../../shared/file-download";
import {
  FILE_VERSION_MAX_BYTES,
  FILE_VERSION_PARAM,
  type FileVersionMismatch,
  isFileVersion,
} from "../../../shared/file-version";
import {
  previewContentType,
  previewKindOf,
  TEXT_PREVIEW_BYTES,
} from "../../../shared/preview-kind";
import type { BotAccessCheck } from "../agents/profile-policy";
import {
  ApprovalNeedsConversationError,
  ApprovalRefusedError,
} from "../approvals/types";
import { type AuditReader, type AuditStore, recordAuditEvent } from "../audit";
import type { AdminScope } from "../auth/admin-scope";
import { isDevActorEmail } from "../auth/dev-actor-email";
import type { AppVariables } from "../auth/guards";
import { requireAdmin } from "../auth/guards";
import type { BotBrowser } from "../browser/bot-browser";
import { DeviceActionError, DeviceOfflineError } from "../devices/channel";
import { DeviceDeliveryError } from "../devices/queue";
import { capabilityFor } from "../tenant/context";
import { computerActionIdentity } from "./action-identity";
import { CANDIDATE_REF } from "./app-discovery";
import {
  type ArtifactAccessDeps,
  type ArtifactScope,
  artifactScopeOf,
  normalizedArtifactPath,
  resolveArtifactAccess,
  resolveKeptArtifact,
} from "./artifact-access";
import {
  type ComputerSeat,
  parseComputerKey,
  personSeat,
  seatText,
} from "./computer-key";
import { DEPLOYMENT_ROUTES } from "./deployment-routes";
import {
  type ActionActor,
  ActionRefusedError,
  ActionUnfinishedError,
  type ComputerGateway,
  ComputerStillStartingError,
  ComputerUnavailableError,
  ElementNotFoundError,
  HandoffRequestError,
  HumanHasControlError,
  NavigationRefusedError,
  StaleSnapshotError,
  WorkspaceNotFoundError,
  WorkspaceRefusedError,
  WorkspaceRequestError,
  WorkspaceTooLargeError,
} from "./gateway";
import { createFrameKeeper } from "./page-frame-capture";
import type { PageFrameStore } from "./page-frames";
import { uncheckableRule } from "./policy";
import {
  dryRunAgainstHistory,
  REPLAYABLE_EVENT_TYPES,
  REPLAYABLE_TARGET_TYPES,
} from "./policy-dry-run";
import {
  type PolicyStore,
  parseActionPolicy,
  parsePolicyAuthoring,
  policyChange,
} from "./policy-store";

/**
 * The Bot computer's surface, behind the same session guard as every other API route.
 *
 * The computer has token authentication but no user/session identity. These server routes require a
 * session guard because `COMPUTER_TOKEN` proves the caller is an internal service, not which user is
 * asking to drive the browser.
 *
 * Every computer call goes through the gateway. That is the governance seam: each acting route in
 * this file passes through a policy decision and audit row before it reaches the computer.
 */

/** The three file routes a scope may name, each answered by the same rule (`resolveFileRequest`). */
const SCOPED_FILE_ROUTES = new Set(["download", "preview", "text"]);

/**
 * Whether `path` is exactly one of this Bot's scoped file routes: its last three segments are the
 * Bot, `files` and `download`, `preview` or `text`, under at most the two segments this router is
 * mounted on (`/api/computers`). The Bot is compared as the router decoded it, so an encoded slash
 * cannot stand in for a segment.
 */
function isScopedFilePath(path: string, botId: string): boolean {
  const segments = path.split("/").filter((segment) => segment !== "");
  if (segments.length < 3 || segments.length > 5) return false;
  const [bot, files, route] = segments.slice(-3);
  let named: string;
  try {
    named = decodeURIComponent(bot ?? "");
  } catch {
    return false;
  }
  return (
    files === "files" && SCOPED_FILE_ROUTES.has(route ?? "") && named === botId
  );
}

export function createComputerRoutes(
  gateway: ComputerGateway,
  policyStore: PolicyStore,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  /**
   * Whether the caller may act as the Bot in the path. Required rather than optional, so a new
   * deployment cannot be wired up without an answer to it.
   */
  canUseBot: BotAccessCheck,
  /** Where the frame a page was opened on is kept. Absent leaves the transcript as it was. */
  pageFrames?: PageFrameStore,
  /**
   * For the policy dry-run, which replays the trail. Optional the way `auditReader` is optional in
   * `createApp`: a deployment wired without one still governs and records actions, and the dry-run
   * endpoint says it cannot answer rather than answering from nothing.
   */
  auditReader?: AuditReader,
  /**
   * The admin capability, for the dry-run's read of the whole trail as `platform` (G01-E P7).
   * Absent (a router built on its own in a test) the read stays in the caller's frame, which sees
   * only that caller's own rows; `createApp` always passes it when it can recognise an administrator.
   */
  adminScope?: Pick<AdminScope, "adminCapability" | "asAdminPlatform">,
  /**
   * The bar above a Bot's screen, for the person holding its wheel (browser/bot-browser.ts), at `/:botId/browser`.
   * Absent: nothing about it is mounted.
   */
  botBrowser?: BotBrowser,
  /**
   * Where a saved boundary is recorded (`computer.policy_changed`). Optional the way `auditReader`
   * is: a deployment wired without a trail still saves its boundary, and has nowhere to record it.
   */
  auditStore?: AuditStore,
  /**
   * What lets a download name the conversation, run or card its file was announced in, for somebody
   * who is not the person whose computer it is on (artifact-access.ts). Absent, every download that
   * carries such a scope is refused.
   */
  artifactAccess?: ArtifactAccessDeps,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  const adminCapability: MiddlewareHandler<{ Variables: AppVariables }> =
    adminScope?.adminCapability ?? ((_context, next) => next());

  /*
   * Whatever the preview and text routes answer that is not a file (a refusal, a 415, an error, the
   * `unavailable` note) is still private and still not to be sniffed into something else. Registered
   * ahead of the guard, so its own 404 is covered too; a file response sets both itself.
   */
  for (const route of ["preview", "text"]) {
    routes.use(`/:botId/files/${route}`, async (context, next) => {
      await next();
      if (!context.res.headers.has("Cache-Control")) {
        context.res.headers.set("Cache-Control", "private, no-store");
      }
      if (!context.res.headers.has("X-Content-Type-Options")) {
        context.res.headers.set("X-Content-Type-Options", "nosniff");
      }
    });
  }

  /**
   * Every route under a Bot id, in one place.
   *
   * The Bot travels in the path, so each route would otherwise have to remember to ask, and the one
   * that forgot would be the whole surface. Reads are gated as well as actions: a screenshot of
   * somebody's Bot is whatever page it is signed into.
   *
   * The answer is the same for a Bot that does not exist and one belonging to somebody else, so this
   * cannot be used to find out which Bots a deployment has.
   */
  routes.use("/:botId/*", requireUser, async (context, next) => {
    const botId = context.req.param("botId");
    /*
     * `/policy` and `/fleet` are this router's own, and they are not about a Bot.
     *
     * Hono matches `/*` against zero segments, so `/policy` arrives here as a Bot called "policy",
     * `canUseBot` quite correctly says there is no such Bot, and the Boundaries screen answers 404
     * for everybody including an administrator. Named rather than inferred from the segment count,
     * because a second deployment-wide route added later should have to think about this line.
     *
     * The name alone is not enough to step aside on, though. Both deployment routes are a single
     * segment, so `/policy/status` is `/:botId/status` and nothing more: skipping the whole subtree
     * would hand the computer of a Bot called `policy` to anybody who can sign in, with the guard
     * never asked rather than merely bypassed. Bot ids are reserved against these names where a Bot
     * is created, so such a Bot should not exist; this is the half that holds if one ever does.
     */
    const path = context.req.path.replace(/\/+$/, "");
    if (botId && DEPLOYMENT_ROUTES.has(botId) && path.endsWith(`/${botId}`)) {
      return next();
    }

    /*
     * A download, preview or text read that names where its file was announced is decided by that
     * rule alone, in the route itself (`artifactScopeOf`), and is not asked whether the person may use
     * the Bot: a member of a group chat may fetch what the chat was shown without being able to drive
     * the owner's employee. Only these three routes, and only a GET; the route answers 404 itself when
     * the rule does not hold.
     */
    if (
      botId &&
      context.req.method === "GET" &&
      isScopedFilePath(path, botId) &&
      artifactScopeOf(context.req.url)
    ) {
      return next();
    }

    if (botId && !(await canUseBot(context.var.actor, botId))) {
      return context.json({ error: "There is no such Bot." }, 404);
    }
    await next();
  });

  /**
   * The seat this request is for: the Bot in the path, for the person asking.
   *
   * Every route under a Bot reaches that Bot on the asker's computer (or on the Bot's own, for an
   * isolated Bot), never on whoever used it last. See computer-key.ts.
   */
  const seatOf = (context: ComputerContext): Promise<ComputerSeat> =>
    gateway.seatFor(
      context.req.param("botId") ?? "default",
      context.var.actor.id,
    );

  // After the guard, so everything under it has passed it.
  if (botBrowser) routes.route("/:botId/browser", botBrowser.routes);

  routes.get("/:botId/status", async (context) => {
    return context.json(await gateway.status(await seatOf(context)));
  });

  /**
   * The frame a watcher polls for, and never the thing that wakes a computer.
   *
   * `screenshot` goes through `locate`, and `locate` resumes a suspended computer and waits for it.
   * Called blind, opening the panel was enough to start a Bot's computer, every poll after that held
   * a request open for the length of a cold start, and the first one to give up was drawn as "can't
   * show the screen". The computer starts on the first thing a Bot does with it; looking at it is
   * not that.
   *
   * So the status is asked first, which reads the provider's own record and touches nothing. A
   * computer that is not ready answers 200 with `ready: false` and its state: an answer, not an
   * error, because a computer that is asleep or starting is behaving normally and the panel draws
   * it as such. Only an unreachable one is a fault, and the state says that too.
   *
   * There is a gap between the two calls, and a computer suspended inside it is woken by the
   * screenshot. The culler suspends after a long idle, so landing in that gap needs a viewer polling
   * at the exact moment of the suspend; the cost is one computer started early, never a wrong frame.
   */
  routes.get("/:botId/screenshot", async (context) => {
    try {
      const seat = await seatOf(context);
      const status = await gateway.status(seat);
      if (status.state !== "ready") {
        return context.json({
          ready: false,
          state: status.state,
          ...(status.reason ? { reason: status.reason } : {}),
        });
      }
      return context.json(
        await gateway.screenshot(seat, undefined, context.var.actor.id),
      );
    } catch (error) {
      return context.json(errorBody(error), statusFor(error));
    }
  });

  routes.get("/:botId/read", async (context) => {
    try {
      return context.json(await gateway.read(await seatOf(context)));
    } catch (error) {
      return context.json(errorBody(error), statusFor(error));
    }
  });

  /*
   * The frame of a page a navigation opened. A gateway that keeps its own (`keepsFrames`: the real one,
   * on every navigation it carries, this route's included) has already done it; one that does not is
   * photographed here, so a navigation is photographed once whoever carried it.
   */
  const keepFrameOf = createFrameKeeper(gateway, pageFrames);

  routes.post("/:botId/navigate", async (context) => {
    const body = (await context.req.json().catch(() => null)) as {
      url?: unknown;
      toolCallId?: unknown;
    } | null;
    if (typeof body?.url !== "string" || !body.url.trim()) {
      return context.json({ error: "A web address is required." }, 400);
    }
    /*
     * Which turn asked, so the picture can be filed under it. Optional: a caller that does not know
     * (the side panel, a script) still navigates, and simply keeps no frame.
     */
    const toolCallId =
      typeof body.toolCallId === "string" ? body.toolCallId : "";

    try {
      const seat = await seatOf(context);
      const result = await gateway.navigate(
        seat,
        {
          id: context.var.actor.id,
          ...(isDevActorEmail(context.var.actor.email)
            ? {}
            : { userId: context.var.actor.id }),
        },
        body.url.trim(),
        toolCallId || undefined,
      );
      if (!gateway.keepsFrames)
        await keepFrameOf(seat, toolCallId, result.url, result.title);
      return context.json(result);
    } catch (error) {
      if (error instanceof ActionRefusedError) {
        return context.json({ error: error.message, rule: error.rule }, 403);
      }
      // A refusal is the rules working, not a fault, so it is a 403 with the reason a person reads.
      // Collapsing it into the same 5xx as an unreachable computer would send somebody looking for
      // an outage that is not happening.
      if (error instanceof NavigationRefusedError) {
        return context.json({ error: error.message }, 403);
      }
      return context.json(errorBody(error), statusFor(error));
    }
  });

  routes.post("/:botId/snapshot", async (context) => {
    try {
      // Sent by a page that carries a task on after its person handed back; older ones send nothing.
      const body: unknown = await context.req.json().catch(() => null);
      const requestId =
        body && typeof body === "object" && "requestId" in body
          ? body.requestId
          : undefined;
      return context.json(
        await gateway.snapshot(
          await seatOf(context),
          undefined,
          typeof requestId === "string" ? requestId : undefined,
        ),
      );
    } catch (error) {
      return context.json(errorBody(error), statusFor(error));
    }
  });

  /**
   * The acting routes.
   *
   * Each one hands the gateway the Bot, the actor and the input, and does no checking
   * of its own beyond the shape of the request. Where a decision gets made is a single place.
   */
  routes.post("/:botId/click", (context) =>
    act(context, gateway.seatFor, (seat, actor, body, signal) => {
      const ref = asRef(body);
      if (!ref) return badRef;
      return gateway.click(seat, actor, ref, signal);
    }),
  );

  routes.post("/:botId/type", (context) =>
    act(context, gateway.seatFor, (seat, actor, body, signal) => {
      const ref = asRef(body);
      if (!ref) return badRef;
      if (typeof body?.text !== "string") {
        return { error: "The text to enter is required." };
      }
      return gateway.type(
        seat,
        actor,
        {
          ...ref,
          text: body.text,
          submit: body?.submit === true,
        },
        signal,
      );
    }),
  );

  routes.post("/:botId/key", (context) =>
    act(context, gateway.seatFor, (seat, actor, body, signal) => {
      if (typeof body?.key !== "string" || !body.key) {
        return { error: "A key name is required, such as Enter or Tab." };
      }
      const ref = asRef(body);
      return gateway.key(
        seat,
        actor,
        {
          key: body.key,
          ...(ref ?? {}),
        },
        signal,
      );
    }),
  );

  routes.post("/:botId/scroll", (context) =>
    act(context, gateway.seatFor, (seat, actor, body) => {
      if (!usableDeltaY(body?.deltaY)) return badDeltaY;
      return gateway.scroll(seat, actor, {
        ...(typeof body?.deltaY === "number" ? { deltaY: body.deltaY } : {}),
      });
    }),
  );

  /**
   * Who has the wheel. Polled by the surface next to the screen, so the person sees the Bot ask for
   * help without reloading anything.
   */
  routes.get("/:botId/control", async (context) => {
    try {
      return context.json(
        await gateway.control(
          await seatOf(context),
          context.req.query("requestId"),
          context.var.actor.id,
        ),
      );
    } catch (error) {
      return context.json(errorBody(error), statusFor(error));
    }
  });

  routes.post("/:botId/control/request", (context) =>
    act(context, gateway.seatFor, (seat, actor, body) =>
      gateway.requestHelp(
        seat,
        actor,
        typeof body?.reason === "string" && body.reason.trim()
          ? body.reason.trim()
          : "It can't continue without you.",
        typeof body?.toolCallId === "string" ? body.toolCallId : undefined,
        // A person taking the wheel themselves says so; anything else is the Bot asking, as it always was.
        body?.source === "manual" ? "manual" : "model",
      ),
    ),
  );

  /**
   * The computers, for the admin surface.
   *
   * Not per-Bot in the path the way the acting routes are: this asks the computer what it holds, and
   * it holds a list. `:botId` is still there because every route under this router has it. The
   * list itself is every computer, so a signed-in user is not enough; an administrator has to ask.
   */
  /**
   * Every computer in the deployment.
   *
   * Its own route rather than `/:botId/computers`, which is what Admin used to call with a
   * placeholder id. That worked until the bot-access middleware arrived: the placeholder is not a
   * Bot, `canUseBot` said so, and the screen 404d for everybody including an administrator, showing
   * an empty page rather than the fleet. The list is deployment-wide, so it is addressed
   * deployment-wide and named in DEPLOYMENT_ROUTES beside `/policy`.
   */
  routes.get("/fleet", requireUser, async (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;

    try {
      return context.json(await gateway.computers());
    } catch (error) {
      return context.json(errorBody(error), statusFor(error));
    }
  });

  /**
   * An administrator acting on one computer from the list: stop, reset or update.
   *
   * Addressed by whose computer it is (`person:<id>` or `bot:<id>`), not by a Bot in the path,
   * because the computer on the list is somebody else's: the Bot routes below act on the asker's own
   * seat. `botId` names one seat on the shared computer, which lists seats rather than computers.
   * A single segment, like `GET /fleet`, so the Bot guard above steps aside for it by name.
   */
  routes.post("/fleet", requireUser, async (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    const body = (await context.req.json().catch(() => null)) as {
      action?: unknown;
      computer?: unknown;
      botId?: unknown;
    } | null;
    const key = parseComputerKey(body?.computer);
    if (!key) {
      return context.json(
        { error: "Say which computer: person:<id> or bot:<id>." },
        400,
      );
    }
    if (
      body?.botId !== undefined &&
      (typeof body.botId !== "string" ||
        !body.botId.trim() ||
        body.botId.length > 200)
    ) {
      return context.json({ error: "botId names one Bot." }, 400);
    }
    const target = {
      key,
      ...(typeof body?.botId === "string" ? { botId: body.botId } : {}),
    };
    const actor = actorOf(context.var.actor);
    try {
      switch (body?.action) {
        case "stop":
          return context.json(await gateway.stopTarget(target, actor));
        case "reset":
          return context.json(await gateway.resetTarget(target, actor));
        case "update":
          return context.json(await gateway.updateTarget(key, actor));
        default:
          return context.json(
            { error: "The action is stop, reset or update." },
            400,
          );
      }
    } catch (error) {
      return actionFailure(context, error);
    }
  });

  routes.get("/:botId/computers", async (context) => {
    // The session guard and the question of whether this person may act as the Bot in the path are
    // both applied by the middleware above. Neither is the question here: the answer is the whole
    // fleet whatever `:botId` says, so it takes administering the deployment.
    const denied = requireAdmin(context);
    if (denied) return denied;

    try {
      return context.json(await gateway.computers());
    } catch (error) {
      return context.json(errorBody(error), statusFor(error));
    }
  });

  /** Stop the browser, keep the logins. */
  routes.post("/:botId/computers/stop", (context) =>
    act(context, gateway.seatFor, (seat, actor) =>
      gateway.stopComputer(seat, actor),
    ),
  );

  /** Delete the profile. Every login goes with it, which is the point and also the danger. */
  routes.post("/:botId/computers/reset", (context) =>
    act(context, gateway.seatFor, (seat, actor) =>
      gateway.resetComputer(seat, actor),
    ),
  );

  /**
   * Move the computer onto the image this deployment now runs. Files and sign-ins stay; a running
   * computer restarts, so this is a person's button and never something a wake does to a busy one.
   */
  routes.post("/:botId/computers/update", (context) =>
    act(context, gateway.seatFor, (seat, actor) =>
      gateway.updateComputer(seat, actor),
    ),
  );

  routes.post("/:botId/control/take", (context) =>
    act(context, gateway.seatFor, (seat, actor, body) =>
      gateway.takeControl(seat, actor, handoffId(body)),
    ),
  );

  /* A Bot whose wheel a person held acts again only once it is handed back here. */
  routes.post("/:botId/control/release", (context) =>
    act(context, gateway.seatFor, (seat, actor, body) =>
      gateway.releaseControl(seat, actor, handoffId(body)),
    ),
  );

  routes.post("/:botId/control/cancel", (context) =>
    act(context, gateway.seatFor, (seat, actor, body) =>
      gateway.cancelControl(seat, actor, handoffId(body)),
    ),
  );

  /** The Bot asking for a value it must not be told. */
  routes.post("/:botId/control/secret", (context) =>
    act(context, gateway.seatFor, (seat, actor, body) => {
      if (typeof body?.ref !== "string" || !body.ref) {
        return {
          error:
            "Say which field the value goes in, using a ref from your snapshot.",
        };
      }
      if (
        typeof body?.snapshotId !== "number" ||
        !Number.isInteger(body.snapshotId)
      ) {
        return { error: "The snapshotId the ref came from is required." };
      }
      return gateway.requestSecret(seat, actor, {
        label:
          typeof body?.label === "string" && body.label.trim()
            ? body.label.trim()
            : "the value this page is asking for",
        ref: body.ref,
        snapshotId: body.snapshotId,
      });
    }),
  );

  /**
   * A person supplying it.
   *
   * The value is read from the body, passed straight through, and referred to nowhere else. Its own
   * route rather than a `kind` on the input route below, so that grepping for where a secret can enter
   * this server returns exactly one place.
   */
  routes.post("/:botId/human/secret", (context) =>
    act(context, gateway.seatFor, (seat, actor, body) => {
      if (typeof body?.text !== "string" || !body.text) {
        return { error: "A value is required." };
      }
      return gateway.supplySecret(seat, actor, body.text);
    }),
  );

  /**
   * A person's own mouse and keyboard.
   *
   * Not through the policy decision, and not audited per keystroke. See `ComputerGateway.humanInput`.
   * The takeover is the audited event; what the person typed during it is deliberately unrecorded,
   * because the reason a takeover exists is to let them enter the thing nothing else should keep.
   */
  routes.post("/:botId/human/:kind", async (context) => {
    const kind = context.req.param("kind");
    if (
      kind !== "click" &&
      kind !== "type" &&
      kind !== "key" &&
      kind !== "scroll"
    ) {
      return context.json({ error: "Unknown input." }, 400);
    }
    const body = (await context.req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    /*
     * Shaped per gesture, like the Bot's acting routes shape theirs. Only scroll was checked:
     * a click with `{"x": "ten"}`, a type with `{"text": 123}` or a key with `{}` travelled
     * to the computer untouched, and the failure surfaced as whatever the computer returned
     * for garbage — mapped here to a 500, or a 200 no-op. The shapes below are the ones the
     * gateway's `HumanInput` type already promises the computer: coordinates in viewport
     * pixels, text to enter, a key name. Scroll keeps its existing check, which allows an
     * absent delta the computer reads as its own default distance.
     */
    if (kind === "click") {
      if (
        typeof body?.x !== "number" ||
        !Number.isFinite(body.x) ||
        typeof body?.y !== "number" ||
        !Number.isFinite(body.y)
      ) {
        return context.json(
          { error: "A click needs numeric x and y coordinates." },
          400,
        );
      }
    }
    if (kind === "type") {
      if (typeof body?.text !== "string") {
        return context.json({ error: "The text to enter is required." }, 400);
      }
    }
    if (kind === "key") {
      if (typeof body?.key !== "string" || !body.key) {
        return context.json(
          { error: "A key name is required, such as Enter or Tab." },
          400,
        );
      }
    }
    if (kind === "scroll" && !usableDeltaY(body?.deltaY)) {
      return context.json(badDeltaY, 400);
    }
    try {
      return context.json(
        await gateway.humanInput(await seatOf(context), {
          ...(body ?? {}),
          // Last, so the checked value wins. Spread over it, a body carrying its own `kind` replaced
          // the one this route had just checked, and the gateway puts that value into the path it
          // calls on the computer.
          kind,
        } as Parameters<typeof gateway.humanInput>[1]),
      );
    } catch (error) {
      return context.json(errorBody(error), statusFor(error));
    }
  });

  /** The Bot's files. Through the gateway, like every other acting call. */
  /**
   * The frame this turn was showing when it opened its page.
   *
   * Read only. Nothing writes through a route: the frame is taken where the navigation happens,
   * which is the one moment the screen is certainly showing the page that was asked for. The surface
   * used to capture it itself, after the turn, and lost the race often enough to show the wrong page
   * or a blank one.
   */
  routes.get("/:botId/page-frame/:toolCallId", async (context) => {
    if (!pageFrames) return context.json({ frame: null });
    // Unvalidated params reach the frame table as-is. Blank or overlong ids can never name a
    // stored frame, so they are refused here instead of becoming junk reads.
    const botId = context.req.param("botId");
    const toolCallId = context.req.param("toolCallId");
    if (!botId.trim() || !toolCallId.trim()) {
      return context.json({ error: "A Bot and a turn are required." }, 400);
    }
    if (botId.length > 200 || toolCallId.length > 200) {
      return context.json({ error: "A Bot and a turn are required." }, 400);
    }
    /*
     * The asker's own seat first, and then the two places a frame of theirs can have been filed
     * before it: their seat on their own computer, when the Bot has since become isolated, and the
     * Bot alone, which is where every frame went before computers were per person. Never another
     * person's seat, so naming a turn cannot read somebody else's screen.
     */
    const seat = await seatOf(context);
    const candidates = [
      ...new Set([
        seatText(seat),
        seatText(personSeat(context.var.actor.id, botId)),
        botId,
      ]),
    ];
    for (const computerId of candidates) {
      const stored = await pageFrames.load(computerId, toolCallId);
      if (stored) return context.json({ frame: stored });
    }
    return context.json({ frame: null });
  });

  routes.post("/:botId/files/list", (context) =>
    act(context, gateway.seatFor, (seat, actor, body) =>
      gateway.listFiles(seat, actor, {
        ...(typeof body?.path === "string" && body.path.trim()
          ? { path: body.path.trim() }
          : {}),
      }),
    ),
  );

  routes.post("/:botId/files/read", (context) =>
    act(context, gateway.seatFor, (seat, actor, body) => {
      if (typeof body?.path !== "string" || !body.path.trim()) {
        return { error: "A file path is required." };
      }
      // A line range (期五): whole numbers from 1, each optional; anything else is a 400.
      for (const field of ["offset", "limit"] as const)
        if (
          body[field] !== undefined &&
          (typeof body[field] !== "number" ||
            !Number.isInteger(body[field]) ||
            (body[field] as number) < 1)
        )
          return { error: `${field} must be a whole number from 1.` };
      return gateway.readFile(seat, actor, {
        path: body.path.trim(),
        ...(typeof body.offset === "number" ? { offset: body.offset } : {}),
        ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
      });
    }),
  );

  /*
   * The coding tools (期五), for the web chat's own registrations: the same calls the unattended
   * tools make. An edit is a change, so the chat sends it through the approval route like a write;
   * this route is what a plain call reaches, and the gateway decides it the same way.
   */
  routes.post("/:botId/files/edit", (context) =>
    act(context, gateway.seatFor, (seat, actor, body) => {
      if (typeof body?.path !== "string" || !body.path.trim()) {
        return { error: "A file path is required." };
      }
      if (
        typeof body.old_string !== "string" ||
        typeof body.new_string !== "string"
      ) {
        return { error: "old_string and new_string are required." };
      }
      return gateway.editFile(seat, actor, {
        path: body.path.trim(),
        old_string: body.old_string,
        new_string: body.new_string,
        replace_all: body.replace_all === true,
      });
    }),
  );

  routes.post("/:botId/files/grep", (context) =>
    act(context, gateway.seatFor, (seat, actor, body) => {
      if (typeof body?.pattern !== "string" || !body.pattern) {
        return { error: "A pattern is required." };
      }
      return gateway.grep(seat, actor, {
        pattern: body.pattern,
        ...(typeof body.path === "string" && body.path.trim()
          ? { path: body.path.trim() }
          : {}),
        ...(typeof body.glob === "string" && body.glob.trim()
          ? { glob: body.glob.trim() }
          : {}),
        ignore_case: body.ignore_case === true,
      });
    }),
  );

  routes.post("/:botId/files/glob", (context) =>
    act(context, gateway.seatFor, (seat, actor, body) => {
      if (typeof body?.pattern !== "string" || !body.pattern.trim()) {
        return { error: "A pattern is required." };
      }
      return gateway.glob(seat, actor, {
        pattern: body.pattern.trim(),
        ...(typeof body.path === "string" && body.path.trim()
          ? { path: body.path.trim() }
          : {}),
      });
    }),
  );

  /**
   * A person downloading a file the Bot generated.
   *
   * This is a GET because a browser download is a navigation, not a JSON action. It still goes
   * through the gateway, so the separate `computer_download_file` intent is decided and audited
   * before the computer is asked for bytes. Ownership is enforced by the `/:botId/*` middleware
   * above, and the response is always an opaque attachment so HTML cannot render on this origin.
   */
  /**
   * Which file a download, preview or text request is for and whose seat it is read from, or the
   * answer to send instead. One function for all three routes, so there is one rule for who may read
   * what and the preview cannot be looser than the download.
   */
  const cancelBody = async (body: unknown) => {
    if (body instanceof ReadableStream) {
      await body.cancel().catch(() => {});
    }
  };

  const recordArtifactAccess = async (
    context: ComputerContext,
    resolved: { botId: string; wanted: string; scope: ArtifactScope | null },
    detail: {
      eventType: "artifact.downloaded" | "artifact.previewed";
      mode: "download" | "preview" | "preview_pdf" | "text";
      kind?: string;
    },
    body?: unknown,
  ) => {
    if (context.req.raw.signal.aborted) {
      await cancelBody(body);
      throw (
        context.req.raw.signal.reason ??
        new DOMException("The operation was aborted.", "AbortError")
      );
    }
    if (!auditStore) return;
    const { scope } = resolved;
    try {
      await recordAuditEvent(auditStore, {
        eventType: detail.eventType,
        targetType: "bot",
        targetId: resolved.botId,
        actorUserId: context.var.actor.id,
        payload: {
          bot: resolved.botId,
          path: resolved.wanted,
          mode: detail.mode,
          ...(detail.kind ? { kind: detail.kind } : {}),
          scopeType:
            scope?.task !== undefined
              ? "task"
              : scope?.channel !== undefined
                ? "channel"
                : "none",
          scopeId: scope?.task ?? scope?.channel ?? null,
          ...(scope?.run !== undefined ? { run: scope.run } : {}),
        },
      });
    } catch (error) {
      await cancelBody(body);
      throw error;
    }
  };

  const resolveFileRequest = async (
    context: ComputerContext,
  ): Promise<
    | {
        seat: ComputerSeat;
        wanted: string;
        botId: string;
        scope: ArtifactScope | null;
        /** 链接指明的那一版（`?sha256=`，见 `shared/file-version.ts`）；没指明就是当前版本。 */
        version?: string;
        /** 指明的那一版是交付时留过底的：它的字节。 */
        kept?: Uint8Array;
      }
    | Response
  > => {
    const botId = context.req.param("botId") ?? "";
    const path = context.req.query("path");
    const scope = artifactScopeOf(context.req.url);
    const version = context.req.query(FILE_VERSION_PARAM);
    if (version !== undefined && !isFileVersion(version)) {
      return context.json({ error: "This file link is not valid." }, 400);
    }
    const wantedVersion = version === undefined ? {} : { version };

    /*
     * A scope, however little of one, is the only rule that applies. It never falls back to the
     * person's own seat, and what it refuses is refused like a Bot that does not exist, with no
     * word on which part did not hold. The file asked for is the one the rule matched.
     */
    if (scope) {
      const named = normalizedArtifactPath(path ?? "");
      const asked = {
        actor: { id: context.var.actor.id, role: context.var.actor.role },
        botId,
        path: named ?? "",
        scope,
      };
      // 交付卡指明了版本：先看交付时留的底，有就不用再去找电脑上现在的那一份。
      const copy =
        artifactAccess && named !== null && version !== undefined
          ? await resolveKeptArtifact({ ...asked, version }, artifactAccess)
          : null;
      if (copy && named !== null) {
        return {
          seat: copy.seat,
          wanted: named,
          botId,
          scope,
          ...wantedVersion,
          kept: copy.bytes,
        };
      }
      const access =
        artifactAccess && named !== null
          ? await resolveArtifactAccess(asked, artifactAccess)
          : null;
      if (!access || named === null) {
        return context.json({ error: "There is no such Bot." }, 404);
      }
      return {
        seat: access.seat,
        wanted: named,
        botId,
        scope,
        ...wantedVersion,
      };
    }
    if (!path?.trim()) {
      return context.json({ error: "A file path is required." }, 400);
    }
    try {
      return {
        seat: await seatOf(context),
        wanted: path.trim(),
        botId,
        scope: null,
        ...wantedVersion,
      };
    } catch (error) {
      return actionFailure(context, error);
    }
  };

  /**
   * 下载、预览、文本三条路由取字节的同一处：链接指明了版本就先核对，没指明就是工作区里现在的文件。
   *
   * 旧消息里的文件名、本轮产物清单、交付卡都带着当时那一版的摘要。交付时留过底的直接给那一份；没有底的核对
   * 工作区里现在的文件，核不上不给字节：内容变了答 409，文件不在了答 410，页面据此告诉人「这个文件后来改过」，
   * 而不是悄悄把新的一版当成原件。
   */
  const openFile = async (
    context: ComputerContext,
    resolved: {
      seat: ComputerSeat;
      wanted: string;
      version?: string;
      kept?: Uint8Array;
    },
  ): Promise<
    Awaited<ReturnType<ComputerGateway["downloadFile"]>> | Response
  > => {
    const { version, kept } = resolved;
    let file: Awaited<ReturnType<ComputerGateway["downloadFile"]>>;
    try {
      file = await gateway.downloadFile(
        resolved.seat,
        actorOf(context.var.actor),
        { path: resolved.wanted, ...(kept ? { kept } : {}) },
        context.req.raw.signal,
      );
    } catch (error) {
      if (version !== undefined && error instanceof WorkspaceNotFoundError)
        return versionMismatch(context, "missing");
      throw error;
    }
    if (version === undefined) return file;
    const bytes = await readVersionedBody(file.body);
    if (
      bytes === null ||
      createHash("sha256").update(bytes).digest("hex") !== version
    )
      return versionMismatch(context, "changed");
    return {
      body: new Blob([bytes]).stream(),
      bytes: bytes.byteLength,
      name: file.name,
    };
  };

  routes.get("/:botId/files/download", async (context) => {
    const resolved = await resolveFileRequest(context);
    if (resolved instanceof Response) return resolved;

    try {
      const file = await openFile(context, resolved);
      if (file instanceof Response) return file;
      await recordArtifactAccess(
        context,
        resolved,
        { eventType: "artifact.downloaded", mode: "download" },
        file.body,
      );
      return new Response(file.body, {
        headers: downloadHeaders(file.name, file.bytes),
      });
    } catch (error) {
      return actionFailure(context, error);
    }
  });

  /*
   * The preview pane's file, shown in place instead of saved. The same access, the same governed
   * read; what differs is the response, and it is made safe in three ways. (1) Only a kind the
   * preview knows (`previewKindOf`) is answered at all; anything else is 415 before the computer is
   * asked. (2) The content type comes from that kind, never from the bytes, and `nosniff` holds the
   * browser to it. (3) The response is sandboxed without this application's origin, so an employee's
   * HTML or a crafted file runs, if at all, as a stranger to the session. An Office file is read as
   * the PDF the computer converts it to.
   */
  routes.get("/:botId/files/preview", async (context) => {
    const resolved = await resolveFileRequest(context);
    if (resolved instanceof Response) return resolved;
    const { seat, wanted, version, kept } = resolved;

    const kind = previewKindOf(wanted);
    const contentType = previewContentType(wanted);
    if (kind !== "office" && !contentType) {
      return context.json({ error: "This file cannot be previewed." }, 415);
    }

    try {
      if (kind === "office") {
        /*
         * 转成 PDF 要用员工的电脑，它只会转工作区里现在的文件：指明了版本就由网关核对，不是那一版就不转，
         * 哪怕留过底（底只能下载，回答里带上 `kept`）。页面据此说「后来改过」，不拿现在的内容冒充。
         */
        const converted = await gateway
          .previewPdf(
            seat,
            actorOf(context.var.actor),
            { path: wanted, ...(version === undefined ? {} : { version }) },
            context.req.raw.signal,
          )
          .catch((error: unknown) => {
            if (
              version !== undefined &&
              error instanceof WorkspaceNotFoundError
            )
              return { missing: true as const };
            throw error;
          });
        if ("missing" in converted || "changed" in converted)
          return versionMismatch(
            context,
            "missing" in converted ? "missing" : "changed",
            kept !== undefined,
          );
        if ("unavailable" in converted) {
          return context.json({ unavailable: true });
        }
        await recordArtifactAccess(
          context,
          resolved,
          { eventType: "artifact.previewed", mode: "preview_pdf", kind },
          converted.body,
        );
        return new Response(converted.body, {
          headers: inlineHeaders(
            pdfNameOf(wanted),
            converted.bytes,
            "application/pdf",
          ),
        });
      }
      const file = await openFile(context, resolved);
      if (file instanceof Response) return file;
      await recordArtifactAccess(
        context,
        resolved,
        {
          eventType: "artifact.previewed",
          mode: "preview",
          ...(kind ? { kind } : {}),
        },
        file.body,
      );
      return new Response(file.body, {
        headers: inlineHeaders(file.name, file.bytes, contentType ?? ""),
      });
    } catch (error) {
      return actionFailure(context, error);
    }
  });

  /*
   * The first `TEXT_PREVIEW_BYTES` of a text-like file, as JSON. The text is a string inside a JSON
   * body, so nothing in it is ever rendered as a page; the stream is cancelled once enough has been
   * read, so a large file costs one mebibyte and not its whole length.
   */
  routes.get("/:botId/files/text", async (context) => {
    const resolved = await resolveFileRequest(context);
    if (resolved instanceof Response) return resolved;
    const { wanted } = resolved;

    const kind = previewKindOf(wanted);
    if (kind !== "markdown" && kind !== "csv" && kind !== "text") {
      return context.json(
        { error: "This file cannot be previewed as text." },
        415,
      );
    }

    try {
      const file = await openFile(context, resolved);
      if (file instanceof Response) return file;
      const { text, truncated } = await readTextHead(file.body);
      await recordArtifactAccess(context, resolved, {
        eventType: "artifact.previewed",
        mode: "text",
        kind,
      });
      return context.json(
        {
          kind,
          text,
          truncated,
          bytes: file.bytes,
        },
        200,
        {
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      );
    } catch (error) {
      return actionFailure(context, error);
    }
  });

  /*
   * A command on the Bot's computer.
   *
   * Same shape as every other acting route: the gateway decides and records, this only shapes the
   * request. `timeoutMs` is validated here against the shell's own bounds (1s floor, 600s ceiling),
   * so a NaN, an Infinity, a negative, or a ten-hour value answers 400 instead of travelling to the
   * computer as a RangeError 500 or a run that outlasts the transport backstop.
   */
  routes.post("/:botId/exec", (context) =>
    act(context, gateway.seatFor, (seat, actor, body, signal) => {
      if (typeof body?.command !== "string" || !body.command.trim()) {
        return { error: "A command is required." };
      }
      if (body.timeoutMs !== undefined) {
        if (
          typeof body.timeoutMs !== "number" ||
          !Number.isInteger(body.timeoutMs) ||
          body.timeoutMs < 1_000 ||
          body.timeoutMs > 600_000
        ) {
          return {
            error:
              "timeoutMs must be a whole number of milliseconds between 1000 and 600000.",
          };
        }
      }
      // The fourth argument, like every other acting route. Without it the plumbing through
      // gateway.runCommand and into the shell's own abort listener was dead code, and Stop ended the
      // run in the transcript while the command carried on to completion inside the container.
      return gateway.runCommand(
        seat,
        actor,
        {
          command: body.command,
          ...(typeof body.timeoutMs === "number"
            ? { timeoutMs: body.timeoutMs }
            : {}),
        },
        signal,
      );
    }),
  );

  routes.post("/:botId/files/write", (context) =>
    act(context, gateway.seatFor, (seat, actor, body) => {
      if (typeof body?.path !== "string" || !body.path.trim()) {
        return { error: "A file path is required." };
      }
      if (typeof body?.contents !== "string") {
        return { error: "The contents to write are required." };
      }
      return gateway.writeFile(seat, actor, {
        path: body.path.trim(),
        contents: body.contents,
        append: body.append === true,
      });
    }),
  );

  /*
   * The owner's local apps and desktop, for the web chat's own tool registrations (真机验收
   * 2026-11-09: the unattended run had these five tools and the chat did not).
   *
   * Same shape as every other acting route, and the same calls the unattended tools make: the
   * arguments are checked against the tools' own schemas here, and everything else (owner only,
   * device mode only, what is asked about, the sensitive-window floor, the trail) is the gateway's.
   * A plain route has no conversation to ask in, so whatever the gate would ask about is refused
   * here; the browser sends those through the approval route, which can ask.
   */
  /*
   * The local apps and the desktop are a per-Bot option on the Bot owner's paired machine, found by
   * the Bot alone (`resolveDevice`), so these routes do not ask which computer the Bot is seated on:
   * the seat they hand on is only the Bot in the path, for the person asking.
   */
  const byBot = async (botId: string, personId: string) =>
    personSeat(personId, botId);

  routes.get("/:botId/local-tools", async (context) =>
    context.json({
      allowed: await gateway.localToolsAllowed(
        context.req.param("botId"),
        actorOf(context.var.actor),
      ),
      // For every viewer, not only the owner: a teammate on a device deployment still runs commands
      // on the paired machine, and the chat words its shell tool by this.
      machine: gateway.machine(),
    }),
  );

  routes.post("/:botId/apps/list", (context) =>
    act(context, byBot, (seat, actor, body, signal) => {
      const input = toolInput(LOCAL_TOOL_INPUT.apps, body);
      if (!input.success) return badToolInput;
      return gateway.listApps(seat.botId, actor, input.data, signal);
    }),
  );

  routes.post("/:botId/apps/call", (context) =>
    act(context, byBot, (seat, actor, body, signal) => {
      const input = toolInput(LOCAL_TOOL_INPUT.appCall, body);
      if (!input.success) return badToolInput;
      return gateway.callApp(seat.botId, actor, input.data, signal);
    }),
  );

  routes.post("/:botId/apps/enable", (context) =>
    act(context, byBot, (seat, actor, body, signal) => {
      const input = toolInput(LOCAL_TOOL_INPUT.appEnable, body);
      if (!input.success) return badToolInput;
      return gateway.enableApp(seat.botId, actor, input.data, signal);
    }),
  );

  routes.post("/:botId/desktop/windows", (context) =>
    act(context, byBot, (seat, actor, body, signal) => {
      const input = toolInput(LOCAL_TOOL_INPUT.desktopWindows, body);
      if (!input.success) return badToolInput;
      return gateway.listDesktopWindows(seat.botId, actor, signal);
    }),
  );

  routes.post("/:botId/desktop/snapshot", (context) =>
    act(context, byBot, (seat, actor, body, signal) => {
      const input = toolInput(LOCAL_TOOL_INPUT.desktopSnapshot, body);
      if (!input.success) return badToolInput;
      return gateway.snapshotDesktop(seat.botId, actor, input.data, signal);
    }),
  );

  /**
   * The policy, readable and writable by an administrator.
   *
   * Here rather than in the admin routes file, because this directory owns the computer and `app.ts`
   * takes one appended line per mount. The storage underneath is durable, so administrator rules
   * remain active after a restart.
   */
  routes.get("/policy", requireUser, (context) => {
    const denied = requireAdmin(context);
    return denied ?? context.json({ policy: policyStore.get() });
  });

  routes.put("/policy", requireUser, async (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;

    const body = (await context.req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const parsed = parseActionPolicy(body);
    if (!parsed.ok) {
      return context.json({ error: parsed.error }, 400);
    }
    const authoring = parsePolicyAuthoring(body?.authoring);
    if (!authoring.ok) {
      return context.json({ error: authoring.error }, 400);
    }
    /*
     * Every rule it adds has to be one the evaluator can run. A deny rule that cannot be evaluated
     * counts as a match, so a typo saved here would stop every action every Bot takes until somebody
     * noticed. Refused with the rule and why, and nothing is saved. Rules already in force are not
     * judged again: see `uncheckableRule`.
     */
    const before = policyStore.get();
    const broken = uncheckableRule(parsed.policy, before);
    if (broken) {
      return context.json({ error: broken.error, rule: broken.rule }, 400);
    }
    try {
      await policyStore.set(parsed.policy, context.var.actor.email);
    } catch {
      /*
       * Saved, or said so. A boundary that is enforced now and gone after the next restart is worse
       * than one that was never set, so a policy that could not be written is reported as a failure
       * rather than quietly held in memory. Nothing changes: the previous policy is still in force.
       */
      return context.json(
        {
          error:
            "Couldn't save that rule. The previous boundary still applies.",
        },
        503,
      );
    }
    const after = policyStore.get();
    if (auditStore) {
      /*
       * After the save, so the trail never records a boundary that did not take. A save the trail
       * could not record is said to be one: the rule is in force, and an admin told only "saved"
       * would believe Audit shows who changed it.
       */
      try {
        await recordAuditEvent(auditStore, {
          eventType: "computer.policy_changed",
          targetType: "policy",
          actorUserId: context.var.actor.id,
          payload: policyChange(
            before,
            after,
            context.var.actor.email,
            authoring.authoring,
          ),
        });
      } catch (error) {
        console.error(
          JSON.stringify({
            type: "policy-change-unrecorded",
            error: String(error),
          }),
        );
        return context.json(
          {
            error:
              "规则已保存，但审计没能记下这次修改。请再保存一次，好让审计记下来。",
          },
          500,
        );
      }
    }
    // Echoed back so a caller can see exactly what is now in force rather than assuming its request
    // was stored verbatim.
    return context.json({ policy: after });
  });

  /**
   * What would this policy have decided, about actions already on the trail?
   *
   * A rule is otherwise written blind: saved first, understood later, from the refusals it produces
   * in production. This answers before the save — the candidate is validated exactly as PUT
   * validates it, replayed over recent judged actions, and the reply names each action it would have
   * decided differently and the rule that would have decided it.
   *
   * A POST that writes nothing: not the policy, and no audit row either. Nothing is decided here —
   * no action is permitted or refused, nothing runs or is stopped — and a trail row for every
   * what-if would bury the rows that record what actually happened. Deployment-wide and named in
   * DEPLOYMENT_ROUTES beside `/policy`, and admin-gated the same way, because history is the
   * administrator's view.
   */
  routes.post(
    "/policy-dry-run",
    requireUser,
    adminCapability,
    async (context) => {
      const denied = requireAdmin(context);
      if (denied) return denied;

      if (!auditReader) {
        return context.json(
          {
            error:
              "This deployment records no readable trail, so there is no history to test against.",
          },
          501,
        );
      }

      const body = (await context.req.json().catch(() => null)) as {
        policy?: unknown;
        limit?: unknown;
      } | null;
      const parsed = parseActionPolicy(body?.policy);
      if (!parsed.ok) {
        return context.json({ error: parsed.error }, 400);
      }

      // Bounded, and biased to recency: the question is what this rule does to the traffic the
      // deployment actually has, and last week's traffic answers that better than a full scan.
      //
      // Strict on purpose. This used to read `typeof limit === "number" ? limit : 200` and clamp,
      // so `"abc"`, `null` and `true` silently became 200, `Infinity` silently became 500, and
      // `NaN` became `NaN` and travelled into `auditReader.list` as one. A what-if answered from
      // the wrong slice of history is worse than no answer, because it is believed.
      const rawLimit = body?.limit;
      let limit = 200;
      if (rawLimit !== undefined) {
        if (
          typeof rawLimit !== "number" ||
          !Number.isInteger(rawLimit) ||
          rawLimit < 1 ||
          rawLimit > 500
        ) {
          return context.json(
            { error: "limit must be a whole number between 1 and 500." },
            400,
          );
        }
        limit = rawLimit;
      }

      // A role removed since sign-in holds no capability: a 403, not a refused platform read.
      if (adminScope && capabilityFor(context.var.actor.id) !== "admin") {
        return context.json({ error: "Administrator access required." }, 403);
      }
      /*
       * A rule that can't be evaluated is reported, not replayed. Replayed, it would match every
       * action it met, fail closed, and the preview would show it stopping everything: true of the
       * broken rule once saved, and nothing like what its author meant. The same check a save makes.
       * After the capability check, so a demoted admin is refused before anything is read; and a
       * candidate with no rules has nothing to check, so the policy in force is not asked for.
       */
      const broken =
        parsed.policy.deny.length + parsed.policy.allow.length > 0
          ? uncheckableRule(parsed.policy, policyStore.get())
          : null;
      if (broken) {
        return context.json({ error: broken.error, rule: broken.rule }, 400);
      }
      // Computer actions and app calls, newest first across both: one policy decides both, and a rule
      // about an app previewed against computer actions alone reports that it changes nothing.
      const recent = () =>
        auditReader.list({
          limit,
          eventType: REPLAYABLE_EVENT_TYPES.join(","),
          targetType: REPLAYABLE_TARGET_TYPES.join(","),
        });
      // The deployment's traffic, not the administrator's own: every judged action is stamped with the
      // person whose Bot took it, so the replay reads the trail as `platform`.
      const { events } = adminScope
        ? await adminScope.asAdminPlatform(context.var.actor, recent)
        : await recent();

      return context.json({
        report: dryRunAgainstHistory(parsed.policy, events),
      });
    },
  );

  return routes;
}

type ComputerContext = Context<{ Variables: AppVariables }>;

/** A request that was rejected before any decision was needed, because it was not a valid action. */
type BadRequest = { error: string };

/**
 * The local-app and desktop tools' arguments, exactly as `headless-tools.ts` and `desktop-tools.ts`
 * take them, so the same call is the same request whichever way it arrives.
 */
const LOCAL_TOOL_INPUT = {
  apps: z.strictObject({ app: z.string().min(1).max(40).optional() }),
  appCall: z.strictObject({
    app: z.string().min(1).max(40),
    // No `*`: the tool is half of the approval scope, where `*` would match every tool.
    tool: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[^*]+$/),
    args: z.record(z.string(), z.unknown()).optional(),
  }),
  appEnable: z.strictObject({ candidate: z.string().regex(CANDIDATE_REF) }),
  desktopWindows: z.strictObject({}),
  desktopSnapshot: z.strictObject({
    windowId: z.string().regex(DESKTOP_WINDOW_ID),
    from: z.string().regex(DESKTOP_REF).optional(),
    screenshot: z.boolean().optional(),
    since: z.string().regex(DESKTOP_SNAPSHOT_ID).optional(),
  }),
};

/** A tool's arguments from a body, less the action id `act` reads from it. */
function toolInput<T extends z.ZodType>(
  schema: T,
  body: Record<string, unknown> | null,
) {
  const { toolCallId: _toolCallId, ...rest } = body ?? {};
  return schema.safeParse(rest);
}

const badToolInput: BadRequest = {
  error: "参数与这个工具的要求不符。",
};

const badRef: BadRequest = {
  error:
    "A ref and the snapshotId it came from are both required. Take a snapshot first.",
};

const badDeltaY: BadRequest = {
  error: "deltaY must be a finite number of pixels.",
};

/**
 * Whether a wheel delta from an untrusted body can be carried out.
 *
 * `typeof value === "number"` is true of `Infinity`, and JSON carries it: `1e999` parses to it. It
 * then survives every comparison on the way down and is erased by `JSON.stringify` on the hop to the
 * computer, which reads the missing field as absent and scrolls its own default distance instead --
 * so the caller is answered 200 for a scroll nobody asked for. Every other number on this surface is
 * already checked at the edge: the timeout on `exec`, the coordinates behind `human/click`. This one
 * was not.
 */
function usableDeltaY(value: unknown): boolean {
  return value === undefined || Number.isFinite(value);
}

/**
 * Shared plumbing for acting routes that use this helper: resolve who is asking, run, and map
 * failures onto statuses.
 *
 * One place, so a new acting route cannot accidentally report a policy refusal as a server error, and
 * so the actor is derived the same way every time.
 */
async function act(
  context: ComputerContext,
  /** Whose computer the Bot runs on for the asker. See `ComputerGateway.seatFor`. */
  seatFor: (botId: string, personId: string) => Promise<ComputerSeat>,
  handler: (
    /** The Bot in the path, on the asker's computer. */
    seat: ComputerSeat,
    actor: ActionActor,
    body: Record<string, unknown> | null,
    /**
     * The person's Stop, as an abort.
     *
     * The surface aborts its request when Stop is pressed; Bun exposes that here, and every acting
     * route passes it on so the abort reaches the Playwright call mid-click. Without it, Stop ended
     * the run in the transcript while the click carried on landing on a live page, harmless most of
     * the time, and not harmless on a Confirm button, which is exactly when Stop gets pressed.
     */
    signal: AbortSignal,
  ) => Promise<unknown> | BadRequest,
) {
  // Always present on these routes, which all declare `:botId`. The fallback exists because this
  // helper is typed against a generic context that cannot know that, and a thrown "undefined bot"
  // would be a worse outcome than naming the one shared computer.
  const botId = context.req.param("botId") ?? "default";
  const record = context.var.actor;
  const body = (await context.req.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;

  try {
    const identity =
      context.req.header("idempotency-key") ??
      (typeof body?.toolCallId === "string" ? body.toolCallId : "");
    if (identity.length > 200)
      return context.json({ error: "The action id is too long." }, 400);
    const seat = await seatFor(botId, record.id);
    const result = await computerActionIdentity.run(identity, () =>
      handler(seat, actorOf(record), body, context.req.raw.signal),
    );
    if (isBadRequest(result)) {
      return context.json(result, 400);
    }
    return context.json(result as Record<string, unknown>);
  } catch (error) {
    return actionFailure(context, error);
  }
}

/** The audit identity derived from the signed-in actor, with the same FK rule as every acting call. A Bot's browser's
 * routes, which sit under these, use it too (browser/bot-browser.ts). */
export function actorOf(record: AppVariables["actor"]): ActionActor {
  return {
    id: record.id,
    // Only a real users row may go in the audit table's foreign key column. The local development
    // actor is not one, so writing it there fails the constraint and loses the row entirely. Who
    // it was is recorded in the payload regardless. See gateway.ts.
    ...(isDevActorEmail(record.email) ? {} : { userId: record.id }),
  };
}

/**
 * One failure shape for JSON acting and binary download routes.
 *
 * A policy refusal names the rule; a workspace refusal does not, because there is no rule to edit.
 * Keeping both here means the download route cannot accidentally turn a boundary into a 500.
 */
function actionFailure(context: ComputerContext, error: unknown) {
  if (error instanceof ActionRefusedError) {
    return context.json({ error: error.message, rule: error.rule }, 403);
  }
  /*
   * The approval gate said no: a disabled tool, a declined action, or one that needs asking where a
   * plain route has nobody to ask. Nothing was carried out, and that is a refusal, not a 500.
   */
  if (error instanceof ApprovalRefusedError) {
    return context.json({ error: error.message }, 403);
  }
  return context.json(errorBody(error), statusFor(error));
}

/**
 * 带版本的链接核不上时的回答：没有附件头、没有一个字节的文件内容，只说是哪一种。
 * `changed`（409）：文件还在，内容已经不是链接指的那一版；`missing`（410）：文件不在了。
 * `kept`：交付时留过底，这里预览不了，但下载给得出。
 */
function versionMismatch(
  context: ComputerContext,
  state: FileVersionMismatch,
  kept = false,
) {
  return state === "missing"
    ? context.json(
        {
          error: "This file is no longer there.",
          version: state,
          ...(kept ? { kept } : {}),
        },
        410,
      )
    : context.json(
        {
          error: "This file has changed since this link was made.",
          version: state,
          ...(kept ? { kept } : {}),
        },
        409,
      );
}

/**
 * 核版本要整份读进来：最多 {@link FILE_VERSION_MAX_BYTES}，超了答 null（这么大的文件从不记版本，
 * 超了就不是记下的那一版）并取消读取。网关给的可能是流，也可能是已经在手的字节。
 */
async function readVersionedBody(
  body: unknown,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const stream = new Response(body as BodyInit).body;
  if (stream === null) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > FILE_VERSION_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** The file's own name with its extension swapped for `.pdf`, which is what the preview serves. */
function pdfNameOf(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  return `${dot > 0 ? name.slice(0, dot) : name || "preview"}.pdf`;
}

/**
 * Up to `TEXT_PREVIEW_BYTES` of a stream as text, then the stream is cancelled. A cut in the middle
 * of a multi-byte character drops the unfinished character rather than showing a replacement mark;
 * bytes that are not UTF-8 anywhere else are replaced, never thrown on.
 */
async function readTextHead(
  body: ReadableStream<Uint8Array>,
): Promise<{ text: string; truncated: boolean }> {
  const reader = body.getReader();
  const head = new Uint8Array(TEXT_PREVIEW_BYTES);
  let filled = 0;
  let truncated = false;
  try {
    while (filled < TEXT_PREVIEW_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = TEXT_PREVIEW_BYTES - filled;
      head.set(value.subarray(0, room), filled);
      filled += Math.min(value.byteLength, room);
      if (value.byteLength > room) {
        truncated = true;
        break;
      }
    }
    if (!truncated && filled === TEXT_PREVIEW_BYTES) {
      // Exactly full: truncated only if another byte is waiting.
      const next = await reader.read();
      truncated = !next.done && next.value.byteLength > 0;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  // `stream: true` and no flush: an incomplete character at the cut is held back, not decoded.
  const text = new TextDecoder("utf-8", { fatal: false }).decode(
    head.subarray(0, filled),
    { stream: truncated },
  );
  return { text, truncated };
}

function isBadRequest(value: unknown): value is BadRequest {
  return (
    !!value &&
    typeof value === "object" &&
    "error" in value &&
    !("action" in value)
  );
}

function asRef(
  body: Record<string, unknown> | null,
): { ref: string; snapshotId: number } | undefined {
  if (typeof body?.ref !== "string" || !body.ref) return undefined;
  /*
   * A snapshot id is an integer the snapshot store handed out. `typeof` alone accepts `1.5` and
   * `Infinity` (valid JSON: `1e999` parses to it), which then never equals the stored integer, so
   * the gateway reports a stale snapshot and the caller retries a request that was malformed.
   * Malformed input is a 400 here, not a 409 staleness.
   */
  if (
    typeof body?.snapshotId !== "number" ||
    !Number.isInteger(body.snapshotId)
  ) {
    return undefined;
  }
  return { ref: body.ref, snapshotId: body.snapshotId };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong.";
}

/**
 * Which HTTP status a failure deserves.
 *
 * Three genuinely different conditions that read identically if they all become 500: the computer is
 * not running (an operator fixes it), the refs are stale (the model fixes it by snapshotting again),
 * and everything else. Navigation established this; the acting routes follow it.
 */
/**
 * What a failed computer call looks like to the caller.
 *
 * One place, because the flag below decides what a Bot does next and a route that renders its own
 * error would silently not carry it. The computer marks a takeover on both the acting path and
 * navigate, and those two are answered by different code here, so the version of this that lived in
 * the acting helper alone fixed one of them.
 */
function errorBody(error: unknown): Record<string, unknown> {
  return {
    error: describe(error),
    ...((error instanceof DeviceActionError ||
      error instanceof DeviceDeliveryError) &&
    error.outcomeUnknown
      ? { outcomeUnknown: true, needsReview: true }
      : {}),
    // Not "the refs are stale, take another snapshot", which is what the surface says without it.
    ...(error instanceof HumanHasControlError
      ? {
          humanHasControl: true,
          requestId: error.requestId,
          handoff: error.handoff,
        }
      : {}),
    ...(error instanceof StaleSnapshotError
      ? {
          stale: true,
          ...(error.snapshotRequired ? { snapshotRequired: true } : {}),
        }
      : {}),
    ...(error instanceof HandoffRequestError
      ? { controlRequestError: true }
      : {}),
    // Why the action on an element that is there did not finish, as the computer named it.
    ...(error instanceof ActionUnfinishedError
      ? { unfinished: error.unfinished }
      : {}),
    /*
     * A cold start that outlasted the wait. Marked so the browser can draw a wait rather than a
     * failure, and tell the model the call was not performed and is worth repeating. Without the
     * flag it reads as any other unavailable computer, which sends a person looking for an outage.
     */
    ...(error instanceof ComputerStillStartingError
      ? { starting: true, notPerformed: true }
      : {}),
    /*
     * A rule asks about this call and it came without the conversation the asking happens in. Marked
     * so the browser sends the same call again through the approval route, which carries it.
     */
    ...(error instanceof ApprovalNeedsConversationError
      ? { needsConversation: true, notPerformed: true }
      : {}),
  };
}

function handoffId(body: Record<string, unknown> | null): string {
  if (
    typeof body?.requestId !== "string" ||
    !body.requestId.trim() ||
    body.requestId.length > 200
  )
    throw new HandoffRequestError("A requestId is required.", 400);
  return body.requestId;
}

function statusFor(error: unknown): 400 | 403 | 404 | 409 | 413 | 500 | 503 {
  if (error instanceof DeviceOfflineError) return 503;
  if (
    error instanceof DeviceActionError ||
    error instanceof DeviceDeliveryError
  )
    return error.outcomeUnknown ? 409 : 400;
  if (error instanceof HandoffRequestError) return error.status;
  if (error instanceof StaleSnapshotError) return 409;
  // Same status as a stale snapshot and for the same reason: nothing is broken, the caller has to do
  // something else first. What differs is what that something is, which the body carries.
  if (error instanceof HumanHasControlError) return 409;
  // The same answer as a stale snapshot, because it is the same instruction: the refs are wrong, take
  // another snapshot. Not 503, which says the computer is unavailable and sends an operator hunting a
  // container that is running perfectly.
  if (error instanceof ElementNotFoundError) return 409;
  // The element is there and the action could not finish. Nothing is broken here either: the caller
  // clears what is in the way, or waits for the page, first.
  if (error instanceof ActionUnfinishedError) return 409;
  // Nothing is broken here either: the call has to come again with its conversation first.
  if (error instanceof ApprovalNeedsConversationError) return 409;
  // A person holding the wheel, or a person driving before taking it. Nothing is broken; the caller
  // has to wait or take control first, and 409 is how both of those are already reported.
  if (
    error instanceof ComputerUnavailableError &&
    /control/i.test(error.message)
  ) {
    return 409;
  }
  if (error instanceof WorkspaceRefusedError) return 403;
  if (error instanceof WorkspaceRequestError) return 400;
  if (error instanceof WorkspaceNotFoundError) return 404;
  if (error instanceof WorkspaceTooLargeError) return 413;
  if (error instanceof ComputerUnavailableError) return 503;
  return 500;
}
