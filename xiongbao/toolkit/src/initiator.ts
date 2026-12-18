/**
 * What caused a turn, or a row on the audit trail, where `actorUserId` is only whose authority it
 * borrowed. Re-exported from audit.ts, which is where the rest of the server reads it.
 */
export type AuditInitiator =
  | { kind: "person" }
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
