import { describe, expect, test } from "bun:test";
import type { BrokerApp, ComposioBroker } from "../src/plugins/broker";
import {
  DIRECTORY_CACHE_MS,
  withDirectoryCache,
} from "../src/plugins/directory-cache";

/**
 * 平台应用目录的进程内缓存（规格 §5.5 的额度门以外那一半）：浏览和添加都读整份目录，用的是站点的平台密钥，
 * 所以一分钟里只问平台一次，失败不记，同时来的几次共用一次。别的方法原样转给平台。
 */
const app = (slug: string): BrokerApp => ({
  slug,
  name: slug,
  description: "",
  logo: null,
  categories: [],
  actionCount: 1,
  connection: { kind: "consent" },
});

function fakeBroker(answers: (() => Promise<BrokerApp[]>)[]) {
  const asked: string[] = [];
  const broker = {
    listApps: async () => {
      asked.push("listApps");
      const next = answers.shift();
      if (!next) throw new Error("asked more often than expected");
      return next();
    },
    ensureAuthConfig: async () => {
      asked.push("ensureAuthConfig");
      return "standing" as const;
    },
  } as unknown as ComposioBroker;
  return { broker, asked };
}

describe("the directory cache", () => {
  test("asks the platform once within a minute, and again after it", async () => {
    let now = 1_000_000;
    const { broker, asked } = fakeBroker([
      async () => [app("gmail")],
      async () => [app("gmail"), app("slack")],
    ]);
    const cached = withDirectoryCache(broker, { now: () => now });
    expect((await cached.listApps()).map((entry) => entry.slug)).toEqual([
      "gmail",
    ]);
    now += DIRECTORY_CACHE_MS - 1;
    expect((await cached.listApps()).map((entry) => entry.slug)).toEqual([
      "gmail",
    ]);
    expect(asked).toEqual(["listApps"]);
    now += 1;
    expect((await cached.listApps()).map((entry) => entry.slug)).toEqual([
      "gmail",
      "slack",
    ]);
    expect(asked).toEqual(["listApps", "listApps"]);
  });

  test("a failure is not kept: the next read asks again", async () => {
    const { broker, asked } = fakeBroker([
      async () => {
        throw new Error("invalid api key");
      },
      async () => [app("gmail")],
    ]);
    const cached = withDirectoryCache(broker, { now: () => 0 });
    await expect(cached.listApps()).rejects.toThrow("invalid api key");
    expect((await cached.listApps()).map((entry) => entry.slug)).toEqual([
      "gmail",
    ]);
    expect(asked).toEqual(["listApps", "listApps"]);
  });

  test("reads that arrive together share one question", async () => {
    let release: (apps: BrokerApp[]) => void = () => {};
    const { broker, asked } = fakeBroker([
      () =>
        new Promise<BrokerApp[]>((resolve) => {
          release = resolve;
        }),
    ]);
    const cached = withDirectoryCache(broker, { now: () => 0 });
    const both = Promise.all([cached.listApps(), cached.listApps()]);
    release([app("gmail")]);
    const [one, two] = await both;
    expect(one.map((entry) => entry.slug)).toEqual(["gmail"]);
    expect(two.map((entry) => entry.slug)).toEqual(["gmail"]);
    expect(asked).toEqual(["listApps"]);
  });

  test("every other method goes to the platform unchanged", async () => {
    const { broker, asked } = fakeBroker([]);
    const cached = withDirectoryCache(broker, { now: () => 0 });
    expect(
      await cached.ensureAuthConfig({
        toolkit: "gmail",
        name: "Gmail",
        connection: { kind: "consent" },
      }),
    ).toBe("standing");
    expect(asked).toEqual(["ensureAuthConfig"]);
  });
});
