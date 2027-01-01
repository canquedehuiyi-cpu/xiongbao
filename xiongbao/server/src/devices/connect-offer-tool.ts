import {
  COMPUTER_ALREADY_CONNECTED,
  OFFER_CONNECT_COMPUTER_TOOL,
} from "@xiongbao/shared/connect-computer";
import type { GrantedTool } from "@xiongbao/toolkit/granted-tool";
import { z } from "zod";

/**
 * The tool a Bot holds while its owner has no computer it could use now: it shows them a card that
 * offers to connect one. That is never paired, and also every paired one switched off: somebody who
 * changed computers has an old one that will not come back, and must be able to connect the new one.
 * And also the one in use being away while another is on, in this conversation where each has its own, and
 * several of them with none said to be the one: the card lets them say which, and nothing does that for
 * them (`createPersonDeviceSelector`).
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
  /**
   * The person's machines this Bot could act on: where there is one per person, that one alone; where a
   * conversation has one of its own (`here`, by its thread), that one.
   */
  devicesOf: (
    tenantId: string,
    here?: string,
  ) => Promise<readonly { online: boolean }[]>;
  /** The conversation under way, known once the tool is called and not while a run's tools are gathered. */
  here?: () => string | undefined;
  /** Whether a conversation of this Bot has one of its own that is off, while others may be on. */
  awaySomewhere?: (tenantId: string) => Promise<boolean>;
}): Promise<GrantedTool[]> {
  const { actorId, botId } = options;
  const theirs = async () =>
    Boolean(actorId) && (await options.ownerOf(botId)) === actorId;
  const none = async (here?: string) =>
    !(await options.devicesOf(actorId, here)).some((device) => device.online);
  const offered = async () =>
    (await theirs()) &&
    ((await none()) || (await options.awaySomewhere?.(actorId)) === true);
  // A read that fails offers nothing: the turn goes on without the card, as it did before there was one.
  if (!(await offered().catch(() => false))) return [];
  const parameters = z.object({}).strict();
  return [
    {
      name: OFFER_CONNECT_COMPUTER_TOOL,
      ref: `devices/${OFFER_CONNECT_COMPUTER_TOOL}`,
      description:
        "Show the person a card that offers to connect their own computer. The one you would use is not connected now: they never connected one, it is switched off, they changed computers, or they have several and have not said which one you use. Call it when their task needs something only that computer has: a window or program open on it, a folder or file kept on it, an app installed on it. Not for work you can do in your own workspace or on the web, and at most once in a conversation. The card asks them; do not ask in words as well.",
      parameters,
      async execute() {
        if (!(await theirs()) || !(await none(options.here?.())))
          return COMPUTER_ALREADY_CONNECTED;
        return "对方面前有一张卡片，可以连接电脑或选用哪一台，也可以先不用。回复只用一句话，说明这件事为什么要用到对方的电脑。连接之前，不要说自己看得到或动得了那台电脑。";
      },
    },
  ];
}
