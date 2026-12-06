import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render } from "@testing-library/react";
import { authKeys } from "@/lib/auth/queries";
import { teamBotKeys } from "@/lib/team-bots";
import { Route as TeamBotsRoute } from "@/routes/_authed/_app/team-bots";

beforeAll(() => GlobalRegistrator.register());
afterEach(() => cleanup());
afterAll(() => GlobalRegistrator.unregister());

async function openTeamBots() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "admin-1",
    email: "admin@example.com",
    name: "管理员",
    role: "admin",
  });
  queryClient.setQueryData(teamBotKeys.all, {
    teamBots: [],
    publishable: [{ id: "bot-temp", name: "临时测试 Bot", title: null }],
  });
  const router = createRouter({
    routeTree: createRootRoute({
      component: TeamBotsRoute.options.component,
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await view.findByText("发布到团队");
  return view;
}

const pressEnter = (element: Element) => {
  const event = new KeyboardEvent("keydown", {
    key: "Enter",
    bubbles: true,
    cancelable: true,
  });
  element.dispatchEvent(event);
  return event;
};

/*
 * Acceptance report v0.2.21, problem 14: a Bot showed as published to the whole team while its form
 * was only being looked at. Chromium and Edge submit a form when Enter is pressed on one of its radio
 * buttons, and 「整个团队」 is the one checked, so moving through the choices with the keyboard
 * published it. Enter there is cancelled; publishing is the button.
 */
test("Enter on an audience choice does not publish", async () => {
  const view = await openTeamBots();
  for (const choice of view.getAllByRole("radio")) {
    expect(pressEnter(choice).defaultPrevented).toBe(true);
  }
});

test("Enter in a typed field is left to the browser", async () => {
  const view = await openTeamBots();
  view.getByLabelText("指定的人或分组").click();
  const people = await view.findByLabelText("指定的人（邮箱）");
  expect(pressEnter(people).defaultPrevented).toBe(false);
});
