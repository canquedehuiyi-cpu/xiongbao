import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  forgetUnsent,
  holdUnsent,
  keepUnsent,
  leaveUnsent,
  newUnsent,
  readyToResend,
  settleUnsent,
  unsentAt,
  unsentPlaces,
  watchUnsent,
} from "@/lib/channels/unsent";
import {
  forgetStart,
  keepStart,
  putDown,
  startFailed,
  startOpened,
  takeStart,
  unstartedOf,
} from "@/lib/channels/unstarted";
import { forgetSession } from "@/lib/session-memory";

/** 没发出去的话记在哪、留多久、几个窗口怎么分（`lib/channels/unsent.ts`、`unstarted.ts`）。 */

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2027-01-01T08:00:00Z");
const alice = { accountId: "alice", channelId: "ch-1" };
const FILE = new File(["三月的账"], "三月.txt", { type: "text/plain" });

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
beforeEach(() => {
  setSystemTime(NOW);
  localStorage.clear();
});
afterEach(() => setSystemTime());
afterAll(() => GlobalRegistrator.unregister());

const later = (ms: number) => setSystemTime(new Date(NOW.getTime() + ms));
const texts = (place: Parameters<typeof unsentAt>[0]) =>
  unsentAt(place).map(({ text }) => text);

/** 另一个窗口写的：同一份存储，拿着它的是别的页。 */
function otherWindowHolds(id: string, at: number): void {
  const key = `xiongbao:unsent:alice:default:ch-1:${id}`;
  const stored = JSON.parse(localStorage.getItem(key) as string);
  localStorage.setItem(
    key,
    JSON.stringify({ ...stored, holder: { page: "other-window", at } }),
  );
}

describe("留多久", () => {
  test("二十九天还在，过了三十天不再列，存的也删掉", () => {
    keepUnsent(
      alice,
      newUnsent({ text: "记着", status: "unsent", hereOnly: true }),
    );
    // 存进去了，就不再说它只在这一页。
    expect(unsentAt(alice)[0]).not.toHaveProperty("hereOnly");
    later(29 * DAY);
    expect(texts(alice)).toEqual(["记着"]);
    later(30 * DAY + 1);
    expect(texts(alice)).toEqual([]);
    expect(localStorage.length).toBe(0);
  });

  test("存的那一份坏了：跳过它，别的照常列", () => {
    keepUnsent(alice, newUnsent({ text: "好的", status: "unsent" }));
    localStorage.setItem("xiongbao:unsent:alice:default:ch-1:bad", "{不是");
    expect(texts(alice)).toEqual(["好的"]);
  });
});

describe("服务器说在路上", () => {
  const real = globalThis.fetch;
  let said: object = {};
  beforeEach(() => {
    globalThis.fetch = (async () =>
      Response.json({
        running: false,
        taken: [],
        unclear: false,
        gone: [],
        arriving: [],
        ...said,
      })) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = real;
  });
  const keep = (status: "unsent" | "unknown") => {
    const message = newUnsent({
      text: "把报价发出去",
      status,
      sentAs: ["m-1"],
    });
    keepUnsent(alice, message);
    return message.id;
  };

  for (const status of ["unsent", "unknown"] as const)
    test(`已经写成${status === "unsent" ? "没送到" : "说不准"}的也改口成正在确认，按重新发送拿不到`, async () => {
      const id = keep(status);
      said = { running: true, arriving: ["m-1"] };
      expect(await readyToResend(alice, id)).toBeNull();
      expect(unsentAt(alice)).toMatchObject([{ status: "checking" }]);
      // 正在确认的，连按都不让按。
      expect(await readyToResend(alice, id)).toBeNull();
      said = { taken: ["m-1"] };
      await settleUnsent(alice);
      expect(unsentAt(alice)).toEqual([]);
    });

  test("在跑的是别的一轮：没送到的照旧能重新发送", async () => {
    const id = keep("unsent");
    said = { running: true };
    expect(await readyToResend(alice, id)).toMatchObject({ id });
  });

  test("升级时碰上旧的进程，它不答这一项：有一轮在跑就先当它在路上", async () => {
    const id = keep("unsent");
    said = { running: true, arriving: undefined };
    expect(await readyToResend(alice, id)).toBeNull();
    expect(unsentAt(alice)).toMatchObject([{ status: "checking" }]);
  });
});

describe("存满了、不让存", () => {
  test("这一页里照样有，说清楚只在这一页；能重发能删；别人一样看不到", () => {
    const real = localStorage;
    const full = {
      getItem: () => null,
      key: () => null,
      length: 0,
      removeItem: () => undefined,
      setItem: () => {
        throw new DOMException("full", "QuotaExceededError");
      },
    };
    const use = (value: unknown) =>
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value,
      });
    use(full);
    try {
      const message = newUnsent({ text: "存不下", status: "unsent" });
      keepUnsent(alice, message);
      expect(unsentAt(alice)).toMatchObject([
        { text: "存不下", hereOnly: true },
      ]);
      expect(texts({ ...alice, accountId: "bob" })).toEqual([]);
      expect(holdUnsent(alice, message.id)).toBe(true);
      leaveUnsent(alice, message.id);
      forgetUnsent(alice, message.id);
      expect(texts(alice)).toEqual([]);
    } finally {
      use(real);
    }
  });
});

describe("几个窗口", () => {
  test("别的窗口正在发的，这里不列、也拿不走；那一页没了声音，才由这里接着问", () => {
    const message = newUnsent({
      text: "那边在发",
      status: "sending",
      sentAs: ["m-1"],
    });
    keepUnsent(alice, message, false);
    otherWindowHolds(message.id, NOW.getTime());
    expect(texts(alice)).toEqual([]);
    expect(holdUnsent(alice, message.id)).toBe(false);

    later(90_000);
    expect(holdUnsent(alice, message.id)).toBe(false);
    later(101_000);
    // 不知道送到没有：先确认，不说成没发出去。
    expect(unsentAt(alice)).toMatchObject([
      { text: "那边在发", status: "checking" },
    ]);
    expect(holdUnsent(alice, message.id)).toBe(true);
  });

  test("别的窗口还排着队就没了声音的：写成没发出去，不会自己发", () => {
    const message = newUnsent({ text: "排着", status: "queued" });
    keepUnsent(alice, message, false);
    otherWindowHolds(message.id, NOW.getTime());
    later(101_000);
    expect(unsentAt(alice)).toMatchObject([
      { text: "排着", status: "unsent", sentAs: [] },
    ]);
  });

  test("别的窗口改了就叫一声，别的东西改了不叫", () => {
    let heard = 0;
    const off = watchUnsent(() => {
      heard += 1;
    });
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "xiongbao:unsent:alice:default:ch-1:m",
      }),
    );
    expect(heard).toBe(1);
    window.dispatchEvent(new StorageEvent("storage", { key: "theme" }));
    expect(heard).toBe(1);
    off();
  });
});

describe("这一页走了", () => {
  test("整页离开：排着的写成没发出去；还不知道是谁的不留给下一个人", () => {
    const nobody = { accountId: "", channelId: "x", pageOnly: true };
    keepUnsent(alice, newUnsent({ text: "排着", status: "queued" }));
    keepUnsent(nobody, newUnsent({ text: "没主的", status: "unsent" }));
    window.dispatchEvent(new Event("pagehide"));
    expect(unsentAt(alice)).toMatchObject([{ text: "排着", status: "unsent" }]);
    forgetSession();
    expect(texts(nobody)).toEqual([]);
    expect(texts(alice)).toEqual(["排着"]);
  });

  test("哪几段对话里有：只数本人的", () => {
    const bob = { accountId: "bob", channelId: "ch-9" };
    for (const text of ["一", "二"])
      keepUnsent(alice, newUnsent({ text, status: "unsent" }));
    keepUnsent(bob, newUnsent({ text: "三", status: "unsent" }));
    expect(unsentPlaces("alice")).toEqual([{ channelId: "ch-1", count: 2 }]);
    expect(unsentPlaces("bob")).toEqual([{ channelId: "ch-9", count: 1 }]);
  });

  test("都还在确认有没有送到的那一段写明，有一条确定没送到就不写", () => {
    keepUnsent(alice, newUnsent({ text: "一", status: "checking" }));
    expect(unsentPlaces("alice")).toEqual([
      { channelId: "ch-1", count: 1, asking: true },
    ]);
    keepUnsent(alice, newUnsent({ text: "二", status: "unsent" }));
    expect(unsentPlaces("alice")).toEqual([{ channelId: "ch-1", count: 2 }]);
  });
});

describe("还没有对话的第一句", () => {
  // 这一页还没认出是谁时，记在这一页上，没有账号。
  const nobody = "";

  test("发给几位员工的群组没建成：字、发给谁、文件都放得回去", async () => {
    keepStart("s-1", { text: "一起看看", to: ["a", "b"], files: [FILE] });
    expect(unstartedOf(nobody)).toEqual([]);
    startFailed("s-1", "群组没能建起来。");
    const [kept] = unstartedOf(nobody);
    expect(kept).toMatchObject({
      text: "一起看看",
      to: ["a", "b"],
      files: ["三月.txt"],
      status: "unsent",
      reason: "群组没能建起来。",
    });
    const back = await takeStart(nobody, "s-1");
    expect(back?.message.to).toEqual(["a", "b"]);
    expect(back?.files.map((file) => file.name)).toEqual(["三月.txt"]);
    expect(back?.lost).toEqual([]);
    // 拿到了又没放进输入框：还列着。
    expect(unstartedOf(nobody)).toEqual([]);
    putDown(nobody, "s-1");
    expect(unstartedOf(nobody)).toHaveLength(1);
    forgetStart("s-1");
    expect(unstartedOf(nobody)).toEqual([]);
  });

  test("建好以后就不再算没开始的，也放不回去", async () => {
    keepStart("s-2", { text: "建好了", to: ["a", "b"] });
    startOpened("s-2", "ch-2", []);
    startFailed("s-2", "晚到的失败");
    expect(unstartedOf(nobody)).toEqual([]);
    expect(await takeStart(nobody, "s-2")).toBeNull();
  });
});
