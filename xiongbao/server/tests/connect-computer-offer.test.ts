import { describe, expect, test } from "bun:test";
import { OFFER_CONNECT_COMPUTER_TOOL } from "@xiongbao/shared/connect-computer";
import { connectComputerTools } from "../src/devices/connect-offer-tool";

/**
 * The card that offers to connect a computer: held only where it could help, and it does nothing but
 * put the question in front of the person.
 */
function tools(over: Partial<Parameters<typeof connectComputerTools>[0]> = {}) {
  return connectComputerTools({
    botId: "bot",
    actorId: "owner",
    ownerOf: async () => "owner",
    devicesOf: async () => [],
    ...over,
  });
}

describe("offer_connect_computer", () => {
  test("is held by the owner's own run while no computer is connected", async () => {
    expect((await tools()).map((tool) => tool.name)).toEqual([
      OFFER_CONNECT_COMPUTER_TOOL,
    ]);
    // One is connected: its own tools are there instead.
    expect(await tools({ devicesOf: async () => [{ online: true }] })).toEqual(
      [],
    );
  });

  test("and while every computer they paired is away: the old one may never come back", async () => {
    const away = async () => [{ online: false }, { online: false }];
    expect((await tools({ devicesOf: away })).map((tool) => tool.name)).toEqual(
      [OFFER_CONNECT_COMPUTER_TOOL],
    );
    // One of several is there: nothing to offer.
    const one = async () => [{ online: false }, { online: true }];
    expect(await tools({ devicesOf: one })).toEqual([]);
  });

  test("and while the one they chose is away, though another is on: moving over is theirs to say", async () => {
    // The composition root passes the machine in use alone; the other one does not count.
    const inUse = async () => [{ online: false }];
    expect(await tools({ devicesOf: inUse })).toHaveLength(1);
  });

  test("is never put in front of somebody whose computer the Bot could not use", async () => {
    let read = 0;
    const devicesOf = async () => {
      read += 1;
      return [];
    };
    // A teammate on a shared Bot, a catalogue Bot of nobody's, a run with no person.
    expect(await tools({ actorId: "teammate", devicesOf })).toEqual([]);
    expect(await tools({ ownerOf: async () => null, devicesOf })).toEqual([]);
    expect(await tools({ actorId: "", devicesOf })).toEqual([]);
    // Nor are the owner's machines read for them.
    expect(read).toBe(0);
  });

  test("a read that fails offers nothing and stops no turn", async () => {
    expect(
      await tools({
        devicesOf: async () => {
          throw new Error("database");
        },
      }),
    ).toEqual([]);
  });

  test("tells the Bot what is on the card, and that nothing is reachable yet", async () => {
    let machines: { online: boolean }[] = [{ online: false }];
    const asked: string[] = [];
    const [tool] = await tools({
      devicesOf: async () => machines,
      onAsked: (tenantId) => asked.push(tenantId),
    });
    // Holding the tool asks nobody anything; showing the card does.
    expect(asked).toEqual([]);
    expect(await tool?.execute({})).toContain("连接之前，不要说自己看得到");
    expect(asked).toEqual(["owner"]);
    // Connected since the turn began.
    machines = [{ online: true }];
    expect(await tool?.execute({})).toContain("已经连接了电脑");
    expect(asked).toEqual(["owner"]);
  });
});
