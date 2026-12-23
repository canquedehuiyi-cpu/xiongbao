import { AsyncLocalStorage } from "node:async_hooks";
import {
  type DeviceChannel,
  DeviceOfflineError,
  type DispatchTarget,
  isRunnerAddress,
  parseRunnerAddress,
} from "../devices/channel";
import {
  type ComputerDownload,
  type ComputerEndpoint,
  type ComputerTransport,
  ComputerUnavailableError,
  type SeatAddress,
} from "./client";
import type { NavigateResult } from "./schema";

/** The file actions that only read: they change nothing on the machine. */
const READ_ONLY_FILE_ACTIONS = new Set([
  "files.read",
  "files.list",
  "files.glob",
  "files.grep",
  "files.stat",
  "files.read_bytes",
]);

/**
 * Server-side delivery verification probes (`T-03`): always sent straight to the connected machine
 * (`durable: false`) so an offline device or older runner degrades cleanly to `unverified` without
 * queueing or pausing the owner's computer.
 */
const UNQUEUED_PROBE_ACTIONS = new Set(["files.stat", "files.read_bytes"]);

const unqueuedReads = new AsyncLocalStorage<true>();

/**
 * Run `work` with its file reads sent straight to the connected machine (`durable: false`): never
 * queued, never given a receipt, refused at once when the machine is not connected here. A read that
 * fails (a file that is not there) then cannot leave an unknown receipt that pauses the device.
 *
 * For an unattended run that only reads, such as a project wiki round (`project-wiki/runner.ts`): it
 * reads many files nobody picked, and a wrong guess must not stop the owner's machine until they check
 * it. A paused device still refuses these reads (`DeviceChannel.dispatch`).
 */
export function withUnqueuedReads<T>(work: () => T): T {
  return unqueuedReads.run(true, work);
}

/**
 * The same `ComputerTransport` the gateway already speaks, answered by a frame over the tenant's own
 * machine rather than an HTTP call to this deployment's container (ticket 017).
 *
 * It exists at this seam on purpose. `ComputerGateway` decides an action, writes the audit row, and
 * then asks the transport to carry it; nothing between those steps knows or needs to know whether the
 * answer came from a container or from a laptop in somebody's study. A second dispatch path built
 * beside the gateway would be a policy, an approval gate and an audit trail with two implementations —
 * the shape in which one of them is always the stale one.
 */

/**
 * The calls that drive a browser, and so need to say whose browser it is.
 *
 * Not the file and shell calls: those reach this machine as itself, confined by the workspace it was
 * started in, and adding an identity to a frame they do not read would only make the audit trail and
 * the wire disagree about what a `files.write` contains.
 */
const BROWSER_ACTIONS = new Set([
  "navigate",
  "read",
  "snapshot",
  "screenshot",
  "click",
  "type",
  "key",
  "scroll",
]);

/**
 * One transport for a deployment that has both: its own computer over HTTP, and the paired machine of
 * a Bot's owner over the runner's socket (`ComputerGatewayOptions.ownersMachine`).
 *
 * The address decides, and only the address: a `runner:` address is a paired machine's and nothing
 * else's, so what is sent to one never reaches the other, and a computer's token never leaves with a
 * frame for somebody's own machine.
 */
export function createSplitTransport(
  own: ComputerTransport,
  paired: ComputerTransport,
): ComputerTransport {
  const of = (endpoint: ComputerEndpoint) =>
    isRunnerAddress(typeof endpoint === "string" ? endpoint : endpoint.url)
      ? paired
      : own;
  return {
    call: (endpoint, ...rest) => of(endpoint).call(endpoint, ...rest),
    post: (endpoint, ...rest) => of(endpoint).post(endpoint, ...rest),
    navigate: (endpoint, ...rest) => of(endpoint).navigate(endpoint, ...rest),
    download: (endpoint, ...rest) => of(endpoint).download(endpoint, ...rest),
  };
}

export function createRunnerTransport(
  channel: DeviceChannel,
  options: {
    /**
     * Send only to a machine that is connected now, whatever the action: nothing waits in the device
     * queue. For cloud mode, where the owner's machine is chosen as it is needed: a call left waiting
     * for one computer would run there after the coworker had done it again on another.
     */
    connectedOnly?: boolean;
  } = {},
): ComputerTransport {
  /*
   * What the gateway hands a transport since computers have seats: an endpoint that may carry its
   * computer's token, and a seat that may name the person too. A paired machine is always named by a
   * bare `runner:` address and the Bot alone (the gateway's `route`), so both are read as strings; the
   * wider shapes are accepted so this transport is a `ComputerTransport` without a cast.
   */
  const urlOf = (endpoint: ComputerEndpoint): string =>
    typeof endpoint === "string" ? endpoint : endpoint.url;
  const botOf = (seat: SeatAddress): string =>
    typeof seat === "string" ? seat : seat.botId;
  const targetOf = (endpoint: ComputerEndpoint): DispatchTarget => {
    const target = parseRunnerAddress(urlOf(endpoint));
    if (!target) {
      throw new ComputerUnavailableError(
        "That computer is not a device this deployment can dispatch to.",
      );
    }
    return target;
  };

  /** The paths the gateway posts to, in the words the runner answers to. */
  const actionFor = (path: string): string => {
    const bare = path.replace(/^\//, "").split("?")[0];
    // --- desktop control (sub-project 2) ---
    if (bare.startsWith("desktop/"))
      return `desktop.${bare.slice("desktop/".length)}`;
    // --- end desktop control ---
    // The coding tools (期五): `files/edit` is `files.edit`, and so on.
    if (bare === "files/edit" || bare === "files/grep" || bare === "files/glob")
      return bare.replace("/", ".");
    if (bare === "files/stat") return "files.stat";
    if (bare === "files/read-bytes") return "files.read_bytes";
    return bare === "exec"
      ? "exec"
      : bare === "files/list"
        ? "files.list"
        : bare === "files/read"
          ? "files.read"
          : bare === "files/write"
            ? "files.write"
            : bare === "apps/tools"
              ? "apps.tools"
              : bare === "apps/call"
                ? "apps.call"
                : // --- app discovery (sub-project 3) ---
                  bare === "apps/discover"
                  ? "apps.discover"
                  : bare === "apps/enable"
                    ? "apps.enable"
                    : // --- end app discovery ---
                      bare;
  };

  /**
   * One coworker's browser, named by the server rather than by the caller.
   *
   * The runner keys a browser profile by these two values, and a profile is a jar of one person's live
   * sessions. Everything the model can write into an action's JSON is therefore overwritten from the
   * two facts the gateway already had: the tenant the device is paired to, and the Bot whose computer
   * this call was governed for. Written last, so an earlier `tenantId` in the payload is the one that
   * loses.
   *
   * An action with no employee to name is refused here rather than passed on, because the runner's
   * alternative is a shared profile — and on a machine a person works on, "shared" means every
   * coworker's logins are one jar any of them can reach.
   */
  const withIdentity = (
    target: DispatchTarget,
    botId: string,
    payload: unknown,
  ): Record<string, unknown> | string => {
    const body: unknown = payload ?? {};
    if (typeof body !== "object" || Array.isArray(body)) {
      return "A browser action's request has to be a set of fields.";
    }
    const tenantId = target.tenantId.trim();
    const employee = botId.trim();
    if (!tenantId || !employee) {
      return "A browser action needs the employee it belongs to, and this one arrived without one.";
    }
    return {
      ...(body as Record<string, unknown>),
      tenantId,
      botId: employee,
    };
  };

  /** The one dispatch path, with the identity stamped on the calls that need it. */
  function carry<T>(
    action: string,
    target: DispatchTarget,
    botId: string,
    payload: unknown,
    timeoutMs?: number,
    idempotencyKey?: string,
    caller?: AbortSignal,
  ): Promise<T> {
    if (options.connectedOnly && !channel.isReachable(target))
      return Promise.reject(new DeviceOfflineError(target.deviceId));
    // --- desktop control (sub-project 2) ---
    /*
     * The desktop is read as it is on screen now: sent only to a connected machine (refused with
     * DeviceOfflineError otherwise), never queued and never given a receipt. No employee identity is
     * stamped on it, because the desktop is the owner's one screen, not a per-employee profile.
     */
    if (action.startsWith("desktop.")) {
      return channel.dispatch<T>(
        target,
        action,
        payload,
        timeoutMs,
        idempotencyKey,
        caller,
        { durable: false },
      );
    }
    // --- end desktop control ---
    /*
     * A local app's tool list decides whether a call asks first, so it has to be the machine's answer
     * now, and it changes nothing: sent straight to the connected machine, never parked in the queue
     * and never given a receipt, so a lost answer cannot pause the device (device MCP bridge §3.4).
     */
    if (
      action === "apps.tools" ||
      // --- app discovery (sub-project 3) ---
      // Discovery only reads. An enable is asked for while the person waits: it happens now or is
      // refused as offline, never parked; enabling the same candidate twice answers the same app.
      action === "apps.discover" ||
      action === "apps.enable" ||
      // --- end app discovery ---
      UNQUEUED_PROBE_ACTIONS.has(action)
    ) {
      return channel.dispatch<T>(
        target,
        action,
        payload,
        timeoutMs,
        idempotencyKey,
        caller,
        { durable: false },
      );
    }
    if (READ_ONLY_FILE_ACTIONS.has(action) && unqueuedReads.getStore()) {
      return channel.dispatch<T>(
        target,
        action,
        payload,
        timeoutMs,
        idempotencyKey,
        caller,
        { durable: false },
      );
    }
    if (!BROWSER_ACTIONS.has(action)) {
      return channel.dispatch<T>(
        target,
        action,
        payload,
        timeoutMs,
        idempotencyKey,
        caller,
      );
    }
    /*
     * A browser action is about the page on screen right now. Queued while the machine is away, it
     * would run later against whatever page is open then, so it is refused instead; only exec and
     * file work waits in the device queue for the runner to come back (audit defect #12).
     */
    if (!channel.isReachable(target)) {
      return Promise.reject(new DeviceOfflineError(target.deviceId));
    }
    const body = withIdentity(target, botId, payload);
    if (typeof body === "string") {
      return Promise.reject(new ComputerUnavailableError(body));
    }
    return channel.dispatch<T>(
      target,
      action,
      body,
      timeoutMs,
      idempotencyKey,
      caller,
    );
  }

  return {
    call<T>(
      baseUrl: ComputerEndpoint,
      botId: SeatAddress,
      path: string,
      init?: RequestInit,
      caller?: AbortSignal,
      timeoutMs?: number,
      idempotencyKey?: string,
    ): Promise<T> {
      // A GET on a computer is a read of its state; the runner answers the same body it would over
      // HTTP, so the payload is whatever the path's own reader wants and the action name is the path.
      const action = actionFor(path);
      return carry<T>(
        action,
        targetOf(baseUrl),
        botOf(botId),
        init?.body ? JSON.parse(String(init.body)) : {},
        timeoutMs,
        idempotencyKey,
        caller,
      );
    },

    post<T>(
      baseUrl: ComputerEndpoint,
      botId: SeatAddress,
      path: string,
      payload: unknown,
      caller?: AbortSignal,
      timeoutMs?: number,
      idempotencyKey?: string,
    ): Promise<T> {
      return carry<T>(
        actionFor(path),
        targetOf(baseUrl),
        botOf(botId),
        payload,
        timeoutMs,
        idempotencyKey,
        caller,
      );
    },

    navigate(
      baseUrl: ComputerEndpoint,
      botId: SeatAddress,
      url: string,
      toolCallId?: string,
    ): Promise<NavigateResult> {
      return carry<NavigateResult>(
        "navigate",
        targetOf(baseUrl),
        botOf(botId),
        { url },
        // A page on a real machine over a home connection is slower than the container's, and the
        // deadline that matters is the one the person is waiting on.
        90_000,
        toolCallId,
      );
    },

    /**
     * Bytes do not cross this channel yet.
     *
     * `ComputerDownload` carries a stream, and a frame carries JSON. Saying so is the whole
     * implementation: answering with a base64 body the caller would never read as a stream would look
     * like a download that worked and a file that is corrupt.
     */
    download(): Promise<ComputerDownload> {
      return Promise.reject(
        new ComputerUnavailableError(
          "Reading a file's bytes off a device is not wired yet; the runner can list, read and write text.",
        ),
      );
    },
  };
}
