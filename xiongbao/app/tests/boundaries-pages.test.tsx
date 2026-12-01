import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RULE_TEMPLATES } from "@/lib/boundaries/rules";
import type { ActionPolicy } from "@/lib/computers/queries";
import { Route as BoundariesRoute } from "@/routes/_authed/settings/approvals/boundaries";
import { Route as RuleRoute } from "@/routes/_authed/settings/approvals/boundaries_.$index";
import { Route as NewRuleRoute } from "@/routes/_authed/settings/approvals/boundaries_.new";
import { teamAdminClient } from "./team-admin-client";
import { editRoute } from "./route-sandbox";

/**
 * The Boundaries screens: the list reads rules by name, adding one saves its name beside it, and
 * removing one takes its name with it. The server is a fake that stores what it is sent.
 */

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 50));
  await GlobalRegistrator.unregister();
});

type Routed = { options: object };
const routes = [
  BoundariesRoute,
  NewRuleRoute,
  RuleRoute,
] as unknown as Routed[];
const pristine = routes.map((route) => ({
  ...route,
  options: { ...route.options },
}));
beforeEach(() => {
  routes.forEach((route, index) => {
    for (const key of Object.keys(route))
      if (!(key in pristine[index]!))
        delete (route as Record<string, unknown>)[key];
    Object.assign(route, pristine[index], {
      options: { ...pristine[index]!.options },
    });
  });
});

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

const custom = 'tool.name == "computer_run" && contains(command, "rm")';
const template = RULE_TEMPLATES[1]!;

let stored: ActionPolicy;
const saved: ActionPolicy[] = [];
/** Every candidate the screens asked the server to replay. */
const replayed: ActionPolicy[] = [];
const NOTHING_REPLAYED = Response.json({
  report: {
    scanned: 0,
    wouldRefuse: 0,
    wouldAllow: 0,
    unchanged: 0,
    changes: [],
  },
});
let replay: (candidate: ActionPolicy) => Response = () =>
  NOTHING_REPLAYED.clone();
function serving(policy: ActionPolicy) {
  stored = policy;
  saved.length = 0;
  replayed.length = 0;
  replay = () => NOTHING_REPLAYED.clone();
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/api/computers/policy") && init?.method === "PUT") {
      stored = JSON.parse(String(init.body)) as ActionPolicy;
      saved.push(stored);
      return Response.json({ policy: stored });
    }
    if (path.endsWith("/api/computers/policy"))
      return Response.json({ policy: stored });
    if (path.endsWith("/api/computers/policy-dry-run")) {
      const { policy: candidate } = JSON.parse(String(init?.body)) as {
        policy: ActionPolicy;
      };
      replayed.push(candidate);
      return replay(candidate);
    }
    if (path.includes("/api/agents"))
      return Response.json({
        agents: [{ id: "general-assistant", name: "General Assistant" }],
      });
    return Response.json({ error: "unexpected" }, { status: 404 });
  }) as typeof fetch;
}

function open(path: string) {
  const root = createRootRoute({ component: Outlet });
  const authed = createRoute({
    id: "/_authed",
    getParentRoute: () => root,
    component: Outlet,
  });
  // 审批与安全下面的子页；守卫（只有团队版管理员进得去）读缓存里的管理员放行。
  const admin = createRoute({
    path: "/settings/approvals",
    getParentRoute: () => authed,
    component: Outlet,
  });
  const wire = (route: unknown, id: string, at: string) =>
    editRoute(route as { update: (options: unknown) => never }, {
      id,
      path: at,
      getParentRoute: () => admin,
    });
  const audit = createRoute({
    path: "/audit",
    getParentRoute: () => admin,
    component: () => null,
  });
  const queryClient = teamAdminClient();
  const router = createRouter({
    context: { queryClient },
    routeTree: root.addChildren([
      authed.addChildren([
        admin.addChildren([
          wire(BoundariesRoute, "/boundaries", "/boundaries"),
          wire(NewRuleRoute, "/boundaries_/new", "/boundaries/new"),
          wire(RuleRoute, "/boundaries_/$index", "/boundaries/$index"),
          audit,
        ]),
      ]),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return { view, router };
}

test("the list shows each rule by its name, a template's own name, or as a custom rule", async () => {
  serving({
    mode: "enforce",
    deny: ["true", template.rule, custom],
    allow: ["true"],
    labels: { true: { name: "Stop everything", description: "All of it." } },
  });
  const { view } = open("/settings/approvals/boundaries");

  expect(await view.findByText("Stop everything")).toBeTruthy();
  expect(view.getByText("All of it.")).toBeTruthy();
  expect(view.getByText(template.name)).toBeTruthy();
  expect(view.getByText("自定义规则")).toBeTruthy();
  expect(view.getByText(custom)).toBeTruthy();
});

test("adding from a template saves the rule with its name and returns to the list", async () => {
  serving({ mode: "enforce", deny: [], allow: ["true"] });
  const { view, router } = open("/settings/approvals/boundaries/new");

  fireEvent.click(await view.findByText(template.name));
  fireEvent.click(view.getByRole("button", { name: "添加规则" }));

  await waitFor(() => expect(saved).toHaveLength(1));
  expect(saved[0]).toEqual({
    mode: "enforce",
    deny: [template.rule],
    allow: ["true"],
    labels: {
      [template.rule]: {
        name: template.name,
        description: template.description,
      },
    },
  });
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(
      "/settings/approvals/boundaries",
    ),
  );
});

test("removing a rule is confirmed, and takes its name with it", async () => {
  serving({
    mode: "enforce",
    deny: [template.rule, custom],
    allow: ["true"],
    labels: { [custom]: { name: "No rm", description: "" } },
  });
  const { view } = open("/settings/approvals/boundaries/1");

  fireEvent.click(await view.findByRole("button", { name: "删除规则" }));
  expect(saved).toHaveLength(0);
  fireEvent.click(await view.findByRole("button", { name: "删除" }));

  await waitFor(() => expect(saved).toHaveLength(1));
  expect(saved[0]?.deny).toEqual([template.rule]);
  expect(saved[0]?.labels).toEqual({});
});

const salesforceWrites = 'mcp.server == "salesforce" && mcp.effect == "write"';

/** One recorded action as the dry-run reports it. */
function changed(overrides: Record<string, unknown>) {
  return {
    createdAt: "2026-11-09T10:45:00.000Z",
    bot: "general-assistant",
    page: "",
    element: null,
    command: null,
    file: null,
    initiator: { kind: "person", id: "" },
    was: "allowed",
    would: "refused",
    rule: salesforceWrites,
    reason: "Blocked.",
    ...overrides,
  };
}

test("a rule about an app is tested as it is written, and lists the app calls it would stop beside computer actions", async () => {
  // A rule already in force, which this one's answer must not borrow from.
  serving({ mode: "enforce", deny: [custom], allow: ["true"] });
  replay = () =>
    Response.json({
      report: {
        scanned: 9,
        wouldRefuse: 2,
        wouldAllow: 0,
        unchanged: 7,
        changes: [
          changed({
            id: "a",
            kind: "app",
            action: "salesforce/update_record",
            initiator: { kind: "routine", id: "weekly-review" },
          }),
          changed({
            id: "c",
            kind: "computer",
            action: "computer_run_command",
            command: "sf data update record",
          }),
        ],
      },
    });
  const { view } = open("/settings/approvals/boundaries/new");

  fireEvent.click(await view.findByText("自己写"));
  // Typed a key at a time: replayed once it rests, not once a keystroke.
  await userEvent
    .setup({ document })
    .type(view.getByLabelText("规则"), salesforceWrites);

  // Nobody presses anything: the answer arrives under the rule.
  expect(view.queryByRole("button", { name: /test/i })).toBeNull();
  expect(
    await view.findByText("最近记录的 9 个动作里，这条规则会拦下 2 个。"),
  ).toBeTruthy();
  // Once, when the rule rested, and the rule on its own: the rule in force stops what it stops
  // whether or not this one is added, so what it would have stopped is no part of this answer.
  expect(replayed).toEqual([
    { mode: "enforce", deny: [salesforceWrites], allow: ["true"] },
  ]);

  // The app call reads as Audit reads it: the action in words, the app's tool, who started it.
  expect(view.getByText("Update record")).toBeTruthy();
  expect(view.getByText("salesforce/update_record")).toBeTruthy();
  expect(view.getByText("由定时任务发起")).toBeTruthy();
  expect(view.getByRole("img", { name: "应用调用" })).toBeTruthy();
  // Beside the computer action it would also stop.
  expect(view.getByText("sf data update record")).toBeTruthy();
  expect(view.getByRole("img", { name: "电脑操作" })).toBeTruthy();
  expect(view.getAllByText("会拦下")).toHaveLength(2);
});

test("a rule that doesn't compile says why under it, and isn't replayed as one that stops everything", async () => {
  serving({ mode: "enforce", deny: [], allow: ["true"] });
  const why =
    'A rule can\'t check "elemnt". It can check tool, intent, bot, actor, initiator, page, element, key, file, command and mcp.';
  replay = (candidate) =>
    Response.json({ error: why, rule: candidate.deny.at(-1) }, { status: 400 });
  const { view } = open("/settings/approvals/boundaries/new");

  fireEvent.click(await view.findByText("自己写"));
  await userEvent
    .setup({ document })
    .type(view.getByLabelText("规则"), 'elemnt.name == "Submit"');

  expect((await view.findByRole("alert")).textContent).toBe(why);
  expect(view.queryByText(/最近记录的/)).toBeNull();
});

test("a rule's page lists the app calls it stopped", async () => {
  serving({
    mode: "enforce",
    deny: [salesforceWrites],
    allow: ["true"],
    labels: {
      [salesforceWrites]: { name: "Never change Salesforce", description: "" },
    },
  });
  replay = () =>
    Response.json({
      report: {
        scanned: 4,
        wouldRefuse: 0,
        wouldAllow: 1,
        unchanged: 3,
        changes: [
          changed({
            id: "s",
            kind: "app",
            action: "salesforce/delete_record",
            was: "refused",
            would: "allowed",
          }),
        ],
      },
    });
  const { view } = open("/settings/approvals/boundaries/0");

  expect(
    await view.findByText("最近记录的 4 个动作里，它拦下了 1 个。"),
  ).toBeTruthy();
  expect(view.getByText("Delete record")).toBeTruthy();
  expect(view.getByText("salesforce/delete_record")).toBeTruthy();
  expect(view.getByText("已拦下")).toBeTruthy();
  // Replayed without the rule: what it stopped is what would have gone through.
  expect(replayed).toEqual([
    { mode: "enforce", deny: [], allow: ["true"], labels: {} },
  ]);
});
