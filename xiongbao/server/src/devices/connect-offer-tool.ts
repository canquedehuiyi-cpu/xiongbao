import { OFFER_CONNECT_COMPUTER_TOOL } from "@xiongbao/shared/connect-computer";
import type { GrantedTool } from "@xiongbao/toolkit/granted-tool";
import { z } from "zod";

/**
 * The tool a Bot holds while its owner has no computer it could use now: it shows them a card that
 * offers to connect one. That is never paired, and also every paired one switched off: somebody who
 * changed computers has an old one that will not come back, and must be able to connect the new one.
 * And also the one they chose being away while another is on: the card lets them move over, which
 * nothing does for them (`createPersonDeviceSelector`).
 *
 * A READ, AND ONLY EVER ONE. It connects nothing, mints no code and changes no setting. The card asks
 * the person, and connecting is theirs to do (the desktop client's own window, or a pairing code).
 *
 * THE OWNER'S OWN RUN ONLY, as the tools it leads to are (`createLocalToolsRule`): somebody else using a
 * shared Bot would be asked to connect a computer that Bot could never use. And only while the machine
 * is not online, so a Bot that can reach one is never offered it.
 */
export async function connectComputerTools(options: {
  botId: string;
  actorId: string;
  ownerOf: (botId: string) => Promise<string | null>;
  /** The person's machines this Bot could act on: where one of several is in use, that one alone. */
  devicesOf: (tenantId: string) => Promise<readonly { online: boolean }[]>;
  /** The person is being shown the card now: a computer they pair from here on is the one they mean. */
  onAsked?: (tenantId: string) => void;
}): Promise<GrantedTool[]> {
  const { actorId, botId } = options;
  const none = async () =>
    Boolean(actorId) &&
    (await options.ownerOf(botId)) === actorId &&
    !(await options.devicesOf(actorId)).some((device) => device.online);
  // A read that fails offers nothing: the turn goes on without the card, as it did before there was one.
  if (!(await none().catch(() => false))) return [];
  const parameters = z.object({}).strict();
  return [
    {
      name: OFFER_CONNECT_COMPUTER_TOOL,
      ref: `devices/${OFFER_CONNECT_COMPUTER_TOOL}`,
      description:
        "Show the person a card that offers to connect their own computer. The one you would use is not connected now: they never connected one, it is switched off, or they changed computers. Call it when their task needs something only that computer has: a window or program open on it, a folder or file kept on it, an app installed on it. Not for work you can do in your own workspace or on the web, and at most once in a conversation. The card asks them; do not ask in words as well.",
      parameters,
      async execute() {
        if (!(await none()))
          return "对方已经连接了电脑，不用再展示卡片。请直接用电脑上的工具继续。";
        options.onAsked?.(actorId);
        return "对方面前有一张卡片，可以连接电脑，也可以先不连。回复只用一句话，说明这件事为什么要用到对方的电脑。连接之前，不要说自己看得到或动得了那台电脑。";
      },
    },
  ];
}
