import { describe, expect, test } from "bun:test";
import {
  type ApprovalContinuation,
  type ApprovalRecord,
  type ApprovalStore,
  approvalAction,
  withApprovalContext,
} from "../src/approvals/types";
import type { AuditStore } from "../src/audit";
import { personSeat } from "../src/computer/computer-key";
import { createComputerGateway } from "../src/computer/gateway";
import { HeadlessToolSuspension } from "../src/computer/headless-tools";
import type { ActionPolicy } from "../src/computer/policy";
import { createRunnerTransport } from "../src/computer/runner-transport";
import { createCallDevices } from "../src/devices/call-device";
import {
  createDeviceChannel,
  type DispatchTarget,
} from "../src/devices/channel";
import {
  createDeviceComputerProvider,
  createDeviceSelector,
} from "../src/devices/selection";
import { runAsTenant } from "../src/tenant/context";
import {
  approvalFixtureModel,
  createApprovalFixtureService,
} from "./helpers/approval-producer-model";

/*
 * AN APPROVAL IS FOR ONE COMPUTER (2026-12-26). In device mode what the person allowed on one of their
 * machines is carried out on that one, whatever the coworker has started on another since and also
 * after the server was started again. Where it cannot be, because that machine was removed or its task
 * has left it, it is another action, asked about again, and never carried out on the other machine.
 *
 * The real picker, gateway, runner transport and channel, and the real approval service over a store
 * in memory; device-safety.integration.test.ts has the same with PostgreSQL behind it.
 */
const OWNER = "owner-1";
const BOT = "bot-1";
const ENFORCE: ActionPolicy = { mode: "enforce", deny: [], allow: ["true"] };

const args = { command: "make clean" };
const continuation = (
  toolName: string,
  toolCallId = "call-1",
  runId = "run-1",
): ApprovalContinuation =>
  ({
    runId,
    threadId: "thread-1",
    toolCallId,
    toolName,
    args,
    messages: [],
  }) as unknown as ApprovalContinuation;

function deployment() {
  const devices = [
    { deviceId: "laptop", online: true },
    { deviceId: "desktop", online: true },
  ];
  const channel = createDeviceChannel();
  /** What each machine was sent, the desktop's own questions left out. */
  const sent: { deviceId: string; action: string }[] = [];
  const pages: Record<string, number> = {};
  for (const { deviceId } of devices) {
    const target: DispatchTarget = { tenantId: OWNER, deviceId };
    channel.attach(target, {
      send(value: string) {
        const frame = JSON.parse(value) as Record<string, unknown>;
        if (frame.type !== "action" || typeof frame.id !== "string") return;
        const { id } = frame;
        const action = String(frame.action);
        if (action !== "desktop.session_status" && action !== "apps.tools")
          sent.push({ deviceId, action });
        // Each machine's browser is on a page of its own and counts its own pages.
        if (action === "snapshot") pages[deviceId] = (pages[deviceId] ?? 0) + 1;
        const output =
          action === "apps.tools"
            ? { tools: [{ name: "delete" }] }
            : action === "desktop.session_status"
              ? { writable: true, platform: "windows" }
              : action === "snapshot"
                ? {
                    snapshotId: pages[deviceId],
                    url: `https://${deviceId}.example/`,
                    elements: [
                      { ref: "e1", role: "button", name: `在${deviceId}上` },
                    ],
                  }
                : action === "shell.exec" || action === "exec"
                  ? { stdout: "", stderr: "", exitCode: 0 }
                  : { ok: true, content: [], delivery: "verified" };
        queueMicrotask(() =>
          channel.settle(target, { type: "result", id, ok: true, output }),
        );
      },
    });
  }
  const pick = () =>
    createDeviceSelector({
      ownerOf: async () => OWNER,
      devicesOf: async () => devices,
      isReachable: (target) =>
        devices.some(({ deviceId }) => deviceId === target.deviceId),
    });
  let selector = pick();
  let unknown: Error | undefined;
  let openedBefore = false;

  const rows = new Map<string, ApprovalRecord>();
  const store = {
    enabled: async () => true,
    setEnabled: async () => {},
    open: async (asked: ApprovalRecord["action"]) => {
      const { machine: _machine, ...before } = asked;
      const value = openedBefore
        ? { ...before, actionDigest: approvalAction(before).actionDigest }
        : asked;
      const id = `approval-${value.toolCallId}`;
      if (!rows.has(id))
        rows.set(id, {
          id,
          ownerUserId: value.actorId,
          action: structuredClone(value),
          status: "pending",
          decision: null,
          result: null,
          createdAt: new Date(0),
          decidedAt: null,
          consumedAt: null,
          completedAt: null,
        } as unknown as ApprovalRecord);
      return structuredClone(rows.get(id) as ApprovalRecord);
    },
    get: async (_owner: string, id: string) =>
      structuredClone(rows.get(id) as ApprovalRecord),
    list: async () => [...rows.values()],
    decide: async (_owner: string, id: string) =>
      structuredClone(rows.get(id) as ApprovalRecord),
    consume: async (_owner: string, id: string, digest: string) => {
      const row = rows.get(id) as ApprovalRecord;
      if (row.action.actionDigest !== digest || row.status !== "approved")
        return false;
      row.status = "consumed";
      return true;
    },
    saveResult: async (
      _owner: string,
      id: string,
      result: ApprovalRecord["result"],
    ) => {
      const row = rows.get(id) as ApprovalRecord;
      if (row.result) return false;
      row.result = structuredClone(result);
      return true;
    },
    finish: async (_owner: string, id: string) => {
      (rows.get(id) as ApprovalRecord).status = "completed";
    },
    rules: async () => [],
    revoke: async () => {},
  } as unknown as ApprovalStore;
  const service = createApprovalFixtureService(store);
  approvalFixtureModel(store);

  const gateway = createComputerGateway({
    provider: createDeviceComputerProvider(),
    auditStore: { insert: async () => undefined } as unknown as AuditStore,
    policy: () => ENFORCE,
    transport: createRunnerTransport(channel),
    resolveDevice: async (botId) => {
      if (unknown) throw unknown;
      return createCallDevices(selector).forCall(botId);
    },
    deviceApps: async () => [
      { ref: "app-1", name: "Files", trustReadOnly: false },
    ],
    approvalGate: service.gate,
  });

  const seat = personSeat(OWNER, BOT);
  const actor = { id: OWNER, userId: OWNER };
  const calls = {
    computer_run_command: () => gateway.runCommand(seat, actor, args),
    computer_write_file: () =>
      gateway.writeFile(seat, actor, { path: "a.txt", contents: "x" }),
    computer_click: () =>
      gateway.click(seat, actor, { ref: "e1", snapshotId: 1 }),
    computer_snapshot: () => gateway.snapshot(seat),
    computer_app_call: () =>
      gateway.callApp(BOT, actor, { app: "Files", tool: "delete" }),
    computer_desktop_launch: () =>
      gateway.launchDesktopApp(BOT, actor, { app: "notepad" }),
  } satisfies Record<string, () => Promise<unknown>>;
  type Call = keyof typeof calls;
  /** What a call answers differs per tool, and no test here reads it. */
  const callTool = (toolName: Call): Promise<unknown> => calls[toolName]();

  return {
    sent,
    rows,
    selector: () => selector,
    /** Off the person's list; what it answers puts it back on. */
    remove: (deviceId: string) => {
      const removed = devices.splice(
        devices.findIndex((device) => device.deviceId === deviceId),
        1,
      );
      return () => devices.unshift(...removed);
    },
    restart: () => {
      // The machines come back in another order: whichever is seen first is picked.
      devices.reverse();
      selector = pick();
    },
    /** Requests are opened as the version before computers were named kept them. */
    beforeComputersWereNamed: () => {
      openedBefore = true;
    },
    /** The picker cannot answer: the person's machines cannot be read, or there is none. */
    cannotTell: (error: Error | undefined) => {
      unknown = error;
    },
    call: (toolName: Call, toolCallId?: string, runId?: string) =>
      withApprovalContext(continuation(toolName, toolCallId, runId), () =>
        callTool(toolName),
      ),
    /** The person allows it, and the server carries it out as the resume sweep does. */
    async allow(toolName: Call, during?: () => void, toolCallId = "call-1") {
      const row = rows.get(`approval-${toolCallId}`) as ApprovalRecord;
      row.status = "approved";
      row.decidedAt = new Date();
      const tool = () =>
        withApprovalContext(
          continuation(toolName, toolCallId, row.action.runId),
          () => callTool(toolName),
        );
      await service.resume(OWNER, row.id, {
        validate: (action: ApprovalRecord["action"]) =>
          service.validateReentry(action, tool),
        execute: () => {
          during?.();
          return tool();
        },
        continue: async () => {},
      } as never);
      return rows.get(row.id) as ApprovalRecord;
    },
  };
}

const TOOLS = [
  "computer_run_command",
  "computer_write_file",
  "computer_click",
  "computer_app_call",
  "computer_desktop_launch",
] as const;

const as = (run: () => Promise<void>) => () => runAsTenant(OWNER, run);

/** Carried out, and on this computer alone. */
const doneOn = (
  deviceId: string,
  d: ReturnType<typeof deployment>,
  done: ApprovalRecord,
) => {
  expect(done.result).toMatchObject({ content: expect.any(String) });
  expect(done.result).not.toHaveProperty("error");
  expect(d.sent.length).toBeGreaterThan(0);
  expect(new Set(d.sent.map((each) => each.deviceId))).toEqual(
    new Set([deviceId]),
  );
};

describe("device mode: an approval is carried out on the computer it was asked for, or not at all", () => {
  for (const toolName of TOOLS) {
    const seePage = async (
      d: ReturnType<typeof deployment>,
      toolCallId = "call-1",
    ) => {
      if (toolName !== "computer_click") return;
      await d.call("computer_snapshot", `snap-${toolCallId}`);
      d.sent.length = 0;
    };

    test(
      `${toolName}: allowed and carried out on the same computer`,
      as(async () => {
        const d = deployment();
        await d.selector().forTask(BOT, "run-1");
        await seePage(d);
        await expect(d.call(toolName)).rejects.toBeInstanceOf(
          HeadlessToolSuspension,
        );
        expect(d.sent).toEqual([]);
        doneOn("laptop", d, await d.allow(toolName));
      }),
    );

    test(
      `${toolName}: allowed after the coworker started something on another computer`,
      as(async () => {
        const d = deployment();
        await d.selector().forTask(BOT, "run-1");
        await seePage(d);
        await expect(d.call(toolName)).rejects.toBeInstanceOf(
          HeadlessToolSuspension,
        );
        expect(await d.selector().forTask(BOT, "run-2")).toMatchObject({
          deviceId: "desktop",
        });
        doneOn("laptop", d, await d.allow(toolName));
      }),
    );

    test(
      `${toolName}: its task had to leave the computer before it was allowed`,
      as(async () => {
        const d = deployment();
        await seePage(d);
        await expect(d.call(toolName)).rejects.toBeInstanceOf(
          HeadlessToolSuspension,
        );
        const back = d.remove("laptop");
        await seePage(d, "call-2");
        await expect(d.call(toolName, "call-2")).rejects.toBeInstanceOf(
          HeadlessToolSuspension,
        );
        back();
        const refused = await d.allow(toolName);
        expect(refused.result?.error).toContain("has changed");
        expect(d.sent).toEqual([]);
      }),
    );

    test(
      `${toolName}: moved between the check and the run`,
      as(async () => {
        const d = deployment();
        await d.selector().forTask(BOT, "run-1");
        await seePage(d);
        await expect(d.call(toolName)).rejects.toBeInstanceOf(
          HeadlessToolSuspension,
        );
        const refused = await d.allow(toolName, () => {
          void d.selector().forTask(BOT, "run-2");
          d.remove("laptop");
        });
        expect(refused.result?.error).toBeTruthy();
        expect(d.sent).toEqual([]);
      }),
    );
  }

  test(
    "the server was started again, and would now pick another computer",
    as(async () => {
      const d = deployment();
      await expect(d.call("computer_run_command")).rejects.toBeInstanceOf(
        HeadlessToolSuspension,
      );
      d.restart();
      expect(await d.selector().forBot(BOT)).toMatchObject({
        deviceId: "desktop",
      });
      doneOn("laptop", d, await d.allow("computer_run_command"));
    }),
  );

  test(
    "a button on each computer's page: each is told by its own page, and pressed there",
    as(async () => {
      for (const order of [
        ["1", "2"],
        ["2", "1"],
      ]) {
        const d = deployment();
        for (const each of ["1", "2"]) {
          await d.selector().forTask(BOT, `run-${each}`);
          await d.call("computer_snapshot", undefined, `run-${each}`);
          await expect(
            d.call("computer_click", `call-${each}`, `run-${each}`),
          ).rejects.toBeInstanceOf(HeadlessToolSuspension);
        }
        const machines = { "1": "laptop", "2": "desktop" } as Record<
          string,
          string
        >;
        for (const each of ["1", "2"])
          expect(d.rows.get(`approval-call-${each}`)?.action).toMatchObject({
            machine: machines[each],
            target: {
              pageUrl: `https://${machines[each]}.example/`,
              element: { name: `在${machines[each]}上` },
            },
          });
        d.sent.length = 0;
        for (const each of order) {
          const done = await d.allow(
            "computer_click",
            undefined,
            `call-${each}`,
          );
          expect(done.result).not.toHaveProperty("error");
        }
        expect(d.sent).toEqual(
          order.map((each) => ({
            deviceId: String(machines[each]),
            action: "click",
          })),
        );
      }
    }),
  );

  test(
    "the computer was removed, and the other one is asked about anew",
    as(async () => {
      const d = deployment();
      await expect(d.call("computer_run_command")).rejects.toBeInstanceOf(
        HeadlessToolSuspension,
      );
      d.remove("laptop");
      const refused = await d.allow("computer_run_command");
      expect(refused.result?.error).toContain("has changed");
      expect(d.sent).toEqual([]);
      await expect(
        d.call("computer_run_command", "call-2"),
      ).rejects.toBeInstanceOf(HeadlessToolSuspension);
      expect(d.rows.get("approval-call-2")?.action).toMatchObject({
        machine: "desktop",
      });
    }),
  );

  test(
    "an approval from before computers were named is asked about again, not guessed",
    as(async () => {
      const d = deployment();
      d.beforeComputersWereNamed();
      await expect(d.call("computer_run_command")).rejects.toBeInstanceOf(
        HeadlessToolSuspension,
      );
      const kept = d.rows.get("approval-call-1")?.action;
      expect(kept).toMatchObject({ toolCallId: "call-1" });
      expect(kept).not.toHaveProperty("machine");
      const refused = await d.allow("computer_run_command");
      expect(refused.result?.error).toContain("has changed");
      expect(d.sent).toEqual([]);
    }),
  );

  test(
    "no computer could be told when it was asked: nothing is sent to one found since",
    as(async () => {
      const d = deployment();
      d.cannotTell(new Error("电脑列表暂时读不到"));
      await expect(d.call("computer_run_command")).rejects.toBeInstanceOf(
        HeadlessToolSuspension,
      );
      d.cannotTell(undefined);
      const refused = await d.allow("computer_run_command");
      expect(refused.result?.error).toContain("has changed");
      expect(d.sent).toEqual([]);
    }),
  );

  test(
    "a call goes to the computer it was decided for, also when the picker answers another one meanwhile",
    as(async () => {
      let answer = "laptop";
      const sent: string[] = [];
      const channel = createDeviceChannel();
      for (const deviceId of ["laptop", "desktop"]) {
        const target = { tenantId: OWNER, deviceId };
        channel.attach(target, {
          send(value: string) {
            const frame = JSON.parse(value) as Record<string, unknown>;
            if (frame.type !== "action" || typeof frame.id !== "string") return;
            const { id } = frame;
            sent.push(deviceId);
            queueMicrotask(() =>
              channel.settle(target, {
                type: "result",
                id,
                ok: true,
                output: { stdout: "", stderr: "", exitCode: 0 },
              }),
            );
          },
        });
      }
      const gateway = createComputerGateway({
        provider: createDeviceComputerProvider(),
        auditStore: { insert: async () => undefined } as unknown as AuditStore,
        policy: () => ENFORCE,
        transport: createRunnerTransport(channel),
        resolveDevice: async () => ({ tenantId: OWNER, deviceId: answer }),
        // The gate lets it through, and while it was asked the picker moved on.
        approvalGate: async (candidate) => {
          expect(candidate.machine).toBe("laptop");
          answer = "desktop";
          return undefined;
        },
      });
      await gateway.runCommand(
        personSeat(OWNER, BOT),
        { id: OWNER, userId: OWNER },
        args,
      );
      expect(sent).toEqual(["laptop"]);
    }),
  );
});
