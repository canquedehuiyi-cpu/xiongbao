import { describe, expect, test } from "bun:test";
import {
  activeConnectOfferCard,
  COMPUTER_ALREADY_CONNECTED,
  isConnectComputerDeclineTurn,
  OFFER_CONNECT_COMPUTER_TOOL,
  WITHOUT_COMPUTER_MESSAGE,
} from "@xiongbao/shared/connect-computer";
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

  test("and while the one in use is away, or none is said to be: moving over is theirs to say", async () => {
    // The composition root passes the machine in use alone; another one that is on does not count.
    const inUse = async () => [{ online: false }];
    expect(await tools({ devicesOf: inUse })).toHaveLength(1);
    const [tool] = await tools({ devicesOf: async () => [] });
    expect(tool?.description).toContain("have not said which one");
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
    const [tool] = await tools({ devicesOf: async () => machines });
    expect(await tool?.execute({})).toContain("连接之前，不要说自己看得到");
    // Connected since the turn began. The page draws no card for these very words.
    machines = [{ online: true }];
    expect(await tool?.execute({})).toBe(COMPUTER_ALREADY_CONNECTED);
  });
});

describe("connect-computer decline continuation", () => {
  const offerTurn = (toolCallId = "call-1", result = "对方面前有一张卡片") => [
    { role: "user", content: "看看我的桌面窗口" },
    {
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: toolCallId,
          function: { name: OFFER_CONNECT_COMPUTER_TOOL },
        },
      ],
    },
    { role: "tool", toolCallId, content: result },
  ];

  test("detects the automatic continuation right after declining an offered card", () => {
    const messages = [
      ...offerTurn("call-decline"),
      { role: "user", content: WITHOUT_COMPUTER_MESSAGE },
    ];
    expect(isConnectComputerDeclineTurn(messages)).toBe(true);
    expect(activeConnectOfferCard(messages)).toBe("call-decline");

    // Also supports AG-UI text part arrays.
    const arrayMessages = [
      ...offerTurn("call-arr"),
      {
        role: "user",
        content: [{ type: "text", text: WITHOUT_COMPUTER_MESSAGE }],
      },
    ];
    expect(isConnectComputerDeclineTurn(arrayMessages)).toBe(true);
    expect(activeConnectOfferCard(arrayMessages)).toBe("call-arr");
  });

  test("does not block unrelated turns, later user re-asks, or already-connected turns", () => {
    // User sent a new request after the decline continuation finished.
    const reask = [
      ...offerTurn("call-old"),
      { role: "user", content: WITHOUT_COMPUTER_MESSAGE },
      { role: "assistant", content: "好的，已暂不连接。" },
      { role: "user", content: "再帮我看看我电脑桌面上的窗口" },
    ];
    expect(isConnectComputerDeclineTurn(reask)).toBe(false);
    expect(activeConnectOfferCard(reask)).toBeNull();

    // No card was drawn because the computer came online in time.
    const connected = [
      ...offerTurn("call-conn", COMPUTER_ALREADY_CONNECTED),
      { role: "user", content: WITHOUT_COMPUTER_MESSAGE },
    ];
    expect(isConnectComputerDeclineTurn(connected)).toBe(false);
    expect(activeConnectOfferCard(connected)).toBeNull();

    // Same phrase with no preceding offer card is treated as a normal message.
    expect(
      isConnectComputerDeclineTurn([
        { role: "user", content: "你好" },
        { role: "assistant", content: "你好" },
        { role: "user", content: WITHOUT_COMPUTER_MESSAGE },
      ]),
    ).toBe(false);
  });
});
