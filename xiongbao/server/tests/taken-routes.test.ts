import { describe, expect, test } from "bun:test";
import { Hono, type MiddlewareHandler } from "hono";
import type { AgentActor } from "../src/agents/profile-types";
import type { AppVariables } from "../src/auth/guards";
import { createTakenRoutes, type Taken } from "../src/channels/taken";

const defaultAnswer: Taken = {
  running: false,
  unclear: false,
  taken: [],
  arriving: [],
  gone: [],
};

function makeApp(options?: {
  max?: number;
  windowMs?: number;
  now?: () => number;
  answer?: (actor: AgentActor, channelId: string) => Taken | null;
}) {
  const app = new Hono<{ Variables: AppVariables }>();
  const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    const id = context.req.header("x-test-actor") ?? "actor-a";
    context.set("actor", { id, email: `${id}@example.test`, role: "user" });
    await next();
  };
  const check = async (actor: AgentActor, channelId: string) =>
    options?.answer ? options.answer(actor, channelId) : defaultAnswer;
  app.route(
    "/api/channels",
    createTakenRoutes(check, requireUser, {
      max: options?.max ?? 2,
      windowMs: options?.windowMs ?? 10_000,
      now: options?.now ?? (() => 1_000),
    }),
  );
  return app;
}

const post = (
  app: Hono<{ Variables: AppVariables }>,
  actorId: string,
  channelId = "chan-1",
  body: unknown = { ids: ["m1"], since: 100 },
) =>
  app.request(`/api/channels/${channelId}/taken`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-test-actor": actorId,
    },
    body: JSON.stringify(body),
  });

describe("POST /api/channels/:channelId/taken rate limit and validation", () => {
  test("limits repeated checks per actor with 429 and Retry-After without blocking another actor", async () => {
    let clock = 10_000;
    const app = makeApp({ max: 2, windowMs: 5_000, now: () => clock });

    expect((await post(app, "actor-a")).status).toBe(200);
    clock = 11_000;
    expect((await post(app, "actor-a")).status).toBe(200);

    const limited = await post(app, "actor-a");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("4");
    expect(await limited.json()).toEqual({
      error: "核对过于频繁，请稍后再试。",
    });

    // Another actor has its own window.
    expect((await post(app, "actor-b")).status).toBe(200);

    // Once the earliest request drops out of the sliding window, actor-a can check again.
    clock = 15_001;
    expect((await post(app, "actor-a")).status).toBe(200);
  });

  test("rejects malformed bodies with 400 and missing channels with 404", async () => {
    const app = makeApp({
      max: 5,
      answer: (_actor, channelId) =>
        channelId === "missing" ? null : defaultAnswer,
    });

    expect((await post(app, "actor-a", "chan-1", { ids: [] })).status).toBe(
      400,
    );
    expect((await post(app, "actor-a", "missing")).status).toBe(404);
  });

  test("counts invalid requests against the actor rate limit", async () => {
    const app = makeApp({ max: 1, windowMs: 5_000 });
    expect((await post(app, "actor-a", "chan-1", {})).status).toBe(400);
    expect((await post(app, "actor-a", "chan-1")).status).toBe(429);
  });
});
