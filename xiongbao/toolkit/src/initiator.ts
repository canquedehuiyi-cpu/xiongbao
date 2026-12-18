/**
 * What caused a turn, or a row on the audit trail, where `actorUserId` is only whose authority it
 * borrowed. Re-exported from audit.ts, which is where the rest of the server reads it.
 */
export type AuditInitiator =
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
