/** Who asked a colleague's external employee, in a group both are in: the conversation is theirs, all else the colleague's. */
import { eq } from "drizzle-orm";
import type { Database } from "../db/client";
import { groupBotThreads } from "../db/schema";
import { runAsTenant } from "./context";

/** Who asked for a turn in this conversation, when that is not who hired the employee (`hirer`). */
export async function askerOf(
  database: Pick<Database, "select">,
  threadId: string,
  hirer: string,
): Promise<string | null> {
  const [thread] = await runAsTenant("platform", () =>
    database
      .select({ asker: groupBotThreads.ownerUserId })
      .from(groupBotThreads)
      .where(eq(groupBotThreads.threadId, threadId))
      .limit(1),
  );
  return thread && thread.asker !== hirer ? thread.asker : null;
}
