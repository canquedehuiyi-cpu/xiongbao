/**
 * What caused a turn, or a row on the audit trail, where `actorUserId` is only whose authority it
 * borrowed. Re-exported from audit.ts, which is where the rest of the server reads it.
 */
export type AuditInitiator = Cause & {
  /**
   * The turn is one that had waited for its person and goes on. Whoever carries on the next says it anew
   * (`carriedOnBy` in audit.ts), and an initiator read back from storage may be without it.
   */
  resumed?: Resumed;
};
/**
 * `at`: when its person came back to it, with words of their own (`said`) or by approving something. Without
 * it, `turn`: the turn it is still part of, since nobody came back. They said no, or the time ran out.
 * `saidAt`: when they said those words, where they have come back once more since.
 */
export type Resumed = {
  at?: string;
  said?: true;
  saidAt?: string;
  turn?: string;
};
type Cause =
  | {
      kind: "person";
      /**
       * Where the person asked, when others read the answer: `im_group` is a chat app's group (a
       * Feishu group they @-mentioned XiongBao in), whose reply everyone in it reads. Such a run is
       * not given the person's private memory. Absent is the person's own conversation.
       */
      audience?: "im_group";
    }
  | { kind: "deployment" }
  | { kind: "routine"; id: string }
  | {
      kind: "responsibility";
      id: string;
      /**
       * The goal is on trial: its run may only read, as a check-in does, and lists what it would
       * have done instead. Set from the goal's own row where its run is built; absent is a goal
       * working for real.
       */
      trial?: true;
    }
  | { kind: "memory"; id: string }
  | { kind: "handoff"; id: string; origin?: AuditInitiator };
