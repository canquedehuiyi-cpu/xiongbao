import { describe, expect, test } from "bun:test";
import {
  buildResponsibilityTurn,
  readResponsibilityTurn,
} from "@xiongbao/shared/responsibility-turn";
import {
  eventSubject,
  parseResponsibilityEvent,
  subjectOf,
} from "../src/responsibilities/types";
import { markUntrusted } from "../src/untrusted-content";

/**
 * 同一对象的事件合并成一轮（借鉴 agent-autoloop）：what an event is about, and how a run that carries
 * several is put to the model. The folding itself is in `responsibilities-store.integration.test.ts`.
 */
describe("what an event is about", () => {
  test("a GitHub issue, pull request or discussion is its repository and number", () => {
    const repository = { full_name: "Acme/App" };
    expect(eventSubject("github", { repository, issue: { number: 12 } })).toBe(
      "acme/app#12",
    );
    expect(
      eventSubject("github", { repository, pull_request: { number: 7 } }),
    ).toBe("acme/app#7");
    expect(
      eventSubject("github", { repository, discussion: { number: 3 } }),
    ).toBe("acme/app#3");
    // A pull_request event also names it at the top.
    expect(eventSubject("github", { repository, number: 5 })).toBe(
      "acme/app#5",
    );
  });

  test("nothing is folded that names no single thing", () => {
    const repository = { full_name: "Acme/App" };
    // A push, a release, a workflow: the repository alone is many things.
    expect(eventSubject("github", { repository, ref: "main" })).toBeNull();
    expect(eventSubject("github", { issue: { number: 12 } })).toBeNull();
    expect(
      eventSubject("github", {
        repository: { full_name: "not a repository" },
        issue: { number: 12 },
      }),
    ).toBeNull();
    for (const number of [0, -1, 1.5, "12"])
      expect(
        eventSubject("github", { repository, issue: { number } }),
      ).toBeNull();
    // A Slack message in a channel is its own; one in a thread is the thread's.
    expect(eventSubject("slack", { channelId: "C1", ts: "1.2" })).toBeNull();
    expect(
      eventSubject("slack", { channelId: "C1", threadTs: "1712345678.000100" }),
    ).toBe("C1:1712345678.000100");
    // Each manual run is somebody asking; a schedule, an email or a webhook names nothing.
    for (const source of ["manual", "schedule", "email", "webhook"] as const)
      expect(
        eventSubject(source, { repository, issue: { number: 12 } }),
      ).toBeNull();
  });

  test("an ingress spreads it in, and an event's subject is held to identifier characters", () => {
    expect(
      subjectOf("github", {
        repository: { full_name: "acme/app" },
        issue: { number: 1 },
      }),
    ).toEqual({ subject: "acme/app#1" });
    expect(subjectOf("email", {})).toEqual({});
    const event = {
      ownerUserId: "person",
      source: "github",
      externalId: "x",
      type: "issues.opened",
    };
    expect(
      parseResponsibilityEvent({ ...event, subject: "acme/app#1" }),
    ).toMatchObject({ subject: "acme/app#1" });
    for (const subject of ["has space", "", "a".repeat(201), "line\nbreak"])
      expect(() => parseResponsibilityEvent({ ...event, subject })).toThrow();
  });
});

describe("a run that carries several events", () => {
  const parts = {
    instruction: "Triage new issues",
    successCriteria: "Every new issue has a label",
    progress: "",
    trigger: { source: "github", type: "issues.opened" },
    eventData: markUntrusted("[]", "github events"),
    responsibilityId: "goal-1",
  };

  test("is told how many, to handle them together, and still reads back as the goal's turn", () => {
    const turn = buildResponsibilityTurn({ ...parts, events: 3 });
    expect(turn).toContain(
      "This run carries 3 events about the same thing, oldest first",
    );
    expect(readResponsibilityTurn(turn)).toEqual({
      instruction: "Triage new issues",
      trigger: "github/issues.opened",
      responsibilityId: "goal-1",
    });
  });

  test("one event is put as it always was", () => {
    expect(buildResponsibilityTurn({ ...parts, events: 1 })).toBe(
      buildResponsibilityTurn(parts),
    );
    expect(buildResponsibilityTurn(parts)).not.toContain("This run carries");
  });
});
