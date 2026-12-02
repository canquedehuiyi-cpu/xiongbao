import { expect, test } from "bun:test";
import {
  DEFAULT_USER_PREFERENCES,
  type UserPreferences,
} from "@xiongbao/shared/user-preferences";
import { Hono } from "hono";
import type { UserPreferencesStore } from "../src/user-preferences";
import { userPreferencesRoutes } from "../src/user-preferences-routes";

/**
 * The next-step suggestions switch (`nextStepSuggestions`) rides the general preferences path: on
 * until a person turns it off, saved on its own, and refused when it is not true or false.
 */

const WORK_HOURS = {
  start: "09:00",
  end: "18:00",
  timeZone: "Asia/Shanghai",
  weekends: false,
};

function appFixture() {
  const saved = new Map<string, Partial<UserPreferences>>();
  const view = (id: string) => ({
    ...DEFAULT_USER_PREFERENCES,
    ...saved.get(id),
    workHours: WORK_HOURS,
  });
  const store: UserPreferencesStore = {
    claimStarterTour: async () => {},
    read: async (id) => view(id),
    patch: async (id, patch) => {
      const { workHours: _hours, browserTimeZone: _zone, ...general } = patch;
      saved.set(id, { ...saved.get(id), ...general });
      return view(id);
    },
  };
  return new Hono().route(
    "/api/settings/preferences",
    userPreferencesRoutes(async (context, next) => {
      context.set("actor", {
        id: "alice",
        email: "alice@example.com",
        role: "user",
      });
      await next();
    }, store),
  );
}

const path = "/api/settings/preferences";
const patch = (body: unknown) => ({
  method: "PATCH",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

test("next-step suggestions are on for someone who never saved a choice", async () => {
  const response = await appFixture().request(path);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { preferences: UserPreferences };
  expect(body.preferences.nextStepSuggestions).toBe(true);
});

test("turning them off is saved and read back", async () => {
  const app = appFixture();
  const saved = await app.request(path, patch({ nextStepSuggestions: false }));
  expect(saved.status).toBe(200);
  const read = await app.request(path);
  const body = (await read.json()) as { preferences: UserPreferences };
  expect(body.preferences.nextStepSuggestions).toBe(false);
});

test("a value that is not true or false is refused", async () => {
  const response = await appFixture().request(
    path,
    patch({ nextStepSuggestions: "no" }),
  );
  expect(response.status).toBe(400);
});
