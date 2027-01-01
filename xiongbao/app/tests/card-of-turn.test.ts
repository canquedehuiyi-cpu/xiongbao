import { expect, test } from "bun:test";
import type { Message } from "@ag-ui/core";
import {
  COMPUTER_ALREADY_CONNECTED,
  OFFER_CONNECT_COMPUTER_TOOL,
} from "@xiongbao/shared/connect-computer";
import {
  connectAppRefusal,
  SHOW_APP_ACCESS_TOOL,
} from "@xiongbao/shared/connect-prompt";
import { SUBAGENT_TOOL } from "@xiongbao/shared/subagent";
import { SEARCH_TOOLS } from "@xiongbao/shared/tool-search";
import { cardOfTurn } from "../src/components/channels/chat-transcript";
import { TEAM_BOT_CONSENT_MARKER } from "../src/lib/team-bots";

/**
 * Which card of a turn the task may be carried on from without a press (`CardPlace.settled`): the one of a
 * turn that asked for one thing and did nothing else. Everything that is not that is not listed anywhere.
 */
const GMAIL = "mcp__composio-gmail__fetch";
const app = (serverId: string, more: { blocked?: boolean } = {}) =>
  connectAppRefusal({
    serverId,
    title: serverId,
    message: "Connect it and ask again.",
    agentId: "bot",
    ...more,
  });
const access = (serverId: string, blocked = true) =>
  connectAppRefusal({
    serverId,
    title: serverId,
    message: "",
    agentId: "bot",
    reason: "access",
    blocked,
  });
const consent = (serverId: string) =>
  `Refused. ${TEAM_BOT_CONSENT_MARKER}${JSON.stringify({ botId: "shared", serverId, title: serverId })} Ask them.`;
const CARD = "对方面前有一张卡片，可以连接电脑。";

type Step = [name: string, result?: string] | string;
/** A turn of these steps and words, one message each; each step's id is its place in the turn. */
const turn = (...steps: Step[]): Message[] => [
  { id: "u", role: "user", content: "看看桌面上的表格？" },
  ...steps.flatMap((step, at): Message[] => {
    if (typeof step === "string")
      return [{ id: `a${at}`, role: "assistant", content: step }];
    const [name, result] = step;
    const call: Message = {
      id: `a${at}`,
      role: "assistant",
      toolCalls: [
        {
          id: `${at}`,
          type: "function",
          function: { name, arguments: "{}" },
        },
      ],
    };
    return result === undefined
      ? [call]
      : [
          call,
          {
            id: `r${at}`,
            role: "tool",
            toolCallId: `${at}`,
            content: JSON.stringify(result),
          },
        ];
  }),
];

test.each<[string, string, Step[]]>([
  ["the computer", "0", [[OFFER_CONNECT_COMPUTER_TOOL, CARD], "要用到它。"]],
  [
    "found the tool for it first, after a wrong guess",
    "2",
    [
      [
        "computer_desktop_windows",
        "Error: computer_desktop_windows is not a valid tool, try one of [a, b].",
      ],
      [SEARCH_TOOLS, "Tools found: offer_connect_computer"],
      [OFFER_CONNECT_COMPUTER_TOOL, CARD],
    ],
  ],
  [
    "asked twice, drawn once",
    "0",
    [
      [OFFER_CONNECT_COMPUTER_TOOL, CARD],
      [OFFER_CONNECT_COMPUTER_TOOL, CARD],
    ],
  ],
  [
    "an app that refused, then its card, drawn once",
    "0",
    [
      [GMAIL, `Refused. ${app("composio-gmail")}`],
      [SHOW_APP_ACCESS_TOOL, access("composio-gmail")],
    ],
  ],
  ["an app's card", "0", [[SHOW_APP_ACCESS_TOOL, access("composio-gmail")]]],
  ["a coworker's use of their account", "0", [[GMAIL, consent("gmail")]]],
])("%s: that card", (_turn, id, steps) => {
  expect(cardOfTurn(turn(...steps))).toBe(id);
  // What was said in the turns before has no part in it.
  expect(
    cardOfTurn([
      ...turn(["web_search", "3 results"], "要接着找吗？"),
      ...turn(...steps),
    ]),
  ).toBe(id);
});

test.each<[string, Step[]]>([
  ["nothing was asked", ["好的。"]],
  [
    "something else was done first",
    [
      ["web_search", "3 results"],
      [OFFER_CONNECT_COMPUTER_TOOL, CARD],
    ],
  ],
  [
    "something else was done after",
    [
      [OFFER_CONNECT_COMPUTER_TOOL, CARD],
      ["deliver_task", '{"delivered":true,"taskId":"k"}'],
    ],
  ],
  [
    "a subagent did part of it",
    [
      [SUBAGENT_TOOL, "Written into the report."],
      [OFFER_CONNECT_COMPUTER_TOOL, CARD],
    ],
  ],
  [
    "their account asked for, then the same app to be connected: two different things",
    [
      [GMAIL, consent("composio-gmail")],
      [SHOW_APP_ACCESS_TOOL, access("composio-gmail")],
    ],
  ],
  [
    "a step of it has no answer yet",
    [[SEARCH_TOOLS], [OFFER_CONNECT_COMPUTER_TOOL, CARD]],
  ],
  ["the card's own call has none", [[OFFER_CONNECT_COMPUTER_TOOL]]],
  [
    "two apps",
    [
      [SHOW_APP_ACCESS_TOOL, access("composio-gmail")],
      [SHOW_APP_ACCESS_TOOL, access("slack")],
    ],
  ],
  [
    "an app and the computer",
    [
      [SHOW_APP_ACCESS_TOOL, access("composio-gmail")],
      [OFFER_CONNECT_COMPUTER_TOOL, CARD],
    ],
  ],
  [
    "the same app refused twice, which draws two",
    [
      [GMAIL, `Refused. ${app("composio-gmail")}`],
      [GMAIL, `Refused. ${app("composio-gmail")}`],
    ],
  ],
  [
    "two uses of their account",
    [
      [GMAIL, consent("gmail")],
      [GMAIL, consent("gmail")],
    ],
  ],
  ["an app that was ready", [[SHOW_APP_ACCESS_TOOL, access("gmail", false)]]],
  [
    "a computer that was connected by then",
    [[OFFER_CONNECT_COMPUTER_TOOL, COMPUTER_ALREADY_CONNECTED]],
  ],
  [
    "a question in words",
    [[OFFER_CONNECT_COMPUTER_TOOL, CARD], "先用别的办法找找看？"],
  ],
  [
    "a question in English words",
    ["Shall I overwrite it?", [OFFER_CONNECT_COMPUTER_TOOL, CARD]],
  ],
])("%s: none", (_turn, steps) => {
  expect(cardOfTurn(turn(...steps))).toBeUndefined();
});
