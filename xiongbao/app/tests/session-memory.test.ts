import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import {
  rememberWakersSearch,
  wakersReturnSearch,
} from "@/components/wakers/wakers-search";
import { forgetPerson, signOutMutationOptions } from "@/lib/auth/mutations";

/*
 * What a page remembers for the person using it lives in module memory for the life of the tab. A
 * sign-out ends that person's session, so it must not carry over to whoever signs in next in the
 * same tab: the 员工管理 back link used to bring the previous account's search and filters with it.
 */
test("signing out forgets the 员工管理 wall the back link returns to", async () => {
  rememberWakersSearch({ q: "周报", status: "working" });
  expect(wakersReturnSearch()).toEqual({ q: "周报", status: "working" });

  const options = signOutMutationOptions(new QueryClient());
  await options.onSuccess?.(undefined, undefined, undefined, {} as never);

  expect(wakersReturnSearch()).toEqual({});
});

test("signing out clears non-auth account caches and ignores in-flight responses", async () => {
  const client = new QueryClient();
  client.setQueryData(["xiongbao-account", "link"], {
    pending: { id: "aigc-1", userName: "Alice-AIGC" },
  });
  client.setQueryData(["devices", "list"], [{ id: "dev-1", name: "Alice PC" }]);
  client.setQueryData(["team-bots", "consents"], {
    consents: [
      { botId: "bot-1", serverId: "google-drive", decision: "always" },
    ],
    everyBot: [],
  });

  let resolveInFlight!: (value: {
    pending: { id: string; userName: string };
  }) => void;
  const inFlight = client
    .fetchQuery({
      queryKey: ["xiongbao-account", "paused-work"],
      queryFn: () =>
        new Promise<{ pending: { id: string; userName: string } }>(
          (resolve) => {
            resolveInFlight = resolve;
          },
        ),
    })
    .catch(() => undefined);

  forgetPerson(client);

  expect(client.getQueryData(["xiongbao-account", "link"])).toBeUndefined();
  expect(client.getQueryData(["devices", "list"])).toBeUndefined();
  expect(client.getQueryData(["team-bots", "consents"])).toBeUndefined();

  resolveInFlight({ pending: { id: "aigc-1", userName: "Alice-AIGC" } });
  await inFlight;
  expect(
    client.getQueryData(["xiongbao-account", "paused-work"]),
  ).toBeUndefined();
});
