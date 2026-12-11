import { expect, test } from "bun:test";
import { GALLERY as CHARTS } from "@/components/gallery/charts";
import { GALLERY as TABLES } from "@/components/gallery/table";
import type { GalleryComponent } from "@/lib/copilot/gallery-registry";
import {
  answerGalleryCall,
  galleryCallFailure,
} from "@/lib/copilot/gallery-tools";

/**
 * A gallery call whose arguments are valid JSON but not what the component takes.
 *
 * The chat runtime only JSON-parses a frontend tool's arguments before the handler runs. Without its own
 * check the handler told the model "It is now on screen" while the card showed "员工发来的数据读不懂",
 * so the model believed it and never called again. The server's headless path already checks
 * (`server/src/components/headless.ts`); the browser now does too, and says what is wrong so the
 * model can fix it in one more call.
 */

function spec(list: GalleryComponent[], name: string): GalleryComponent {
  const found = list.find((component) => component.name === name);
  if (!found) throw new Error(`no gallery component ${name}`);
  return found;
}

const table = spec(TABLES, "showTable");
const goodTable = {
  title: "本周工时",
  columns: ["团队", "可用工时"],
  rows: [{ cells: ["产品", 24] }],
};

test("arguments that do not fit fail the call, naming the component and what is wrong, before anything is asked", async () => {
  let asked = 0;
  const call = answerGalleryCall(
    table,
    { columns: "团队, 可用工时", rows: [{ cells: ["产品", 24] }] },
    async () => {
      asked += 1;
      return { allowed: true };
    },
  );
  const failure = await call.then(
    () => undefined,
    (error: Error) => error.message,
  );
  expect(failure).toContain("showTable");
  expect(failure).toContain("do not match its declared shape");
  expect(failure).toContain("columns");
  expect(failure).toContain("call showTable again");
  expect(asked).toBe(0);
});

test("arguments that fit go on to the permission check and get the component's confirmation", async () => {
  let asked = 0;
  const answer = await answerGalleryCall(table, goodTable, async () => {
    asked += 1;
    return { allowed: true };
  });
  expect(asked).toBe(1);
  expect(answer).toBe(
    table.confirmation ?? "It is now on screen for the person.",
  );
});

test("a refused component still answers with the refusal, not an error", async () => {
  const answer = await answerGalleryCall(table, goodTable, async () => ({
    allowed: false,
    reason: "这个员工不能用表格。",
  }));
  expect(answer).toContain("这个员工不能用表格。");
  expect(answer).toStartWith("Not shown: ");
});

test("the failed call's card says the data could not be read, as the transcript reloads it", async () => {
  const args = { columns: "团队, 可用工时", rows: [] };
  const message = await answerGalleryCall(table, args, async () => ({
    allowed: true,
  })).then(
    () => "",
    (error: Error) => error.message,
  );
  // The chat runtime turns a thrown handler error into the result `Error: <message>`.
  expect(
    galleryCallFailure(table, {
      status: "complete",
      args,
      result: `Error: ${message}`,
    }),
  ).toBe("员工发来的数据读不懂，请让它再试一次。");
});

test("every chart checks its arguments the same way", async () => {
  for (const chart of CHARTS) {
    if (chart.kind === "decision") continue;
    const failure = await answerGalleryCall(
      chart,
      { data: "not a list" },
      async () => ({ allowed: true }),
    ).then(
      () => undefined,
      (error: Error) => error.message,
    );
    expect([chart.name, failure?.includes(chart.name)]).toEqual([
      chart.name,
      true,
    ]);
  }
});
