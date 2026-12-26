import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEST_ONLY } from "@xiongbao/shared/legal-materials";
import { Hono } from "hono";
import { agreedTerms } from "../../scripts/ci/sign-up-terms.mjs";
import { createLegalConsent } from "../src/legal/consent";
import { loadLegalMaterials, revisionOf } from "../src/legal/materials";
import { createLegalRoutes } from "../src/legal/routes";
import { FICTIONAL_LEGAL } from "./support/fictional-legal";

/** 公布出去的正文、要交回来的编号、发版脚本三处要对得上。 */
const made: string[] = [];
afterAll(() => {
  for (const directory of made)
    rmSync(directory, { recursive: true, force: true });
});

const publishedWith = (changed: Partial<typeof FICTIONAL_LEGAL> = {}) => {
  const packaged = mkdtempSync(join(tmpdir(), "legal-published-"));
  made.push(packaged);
  mkdirSync(join(packaged, "legal"));
  for (const [name, text] of Object.entries({ ...FICTIONAL_LEGAL, ...changed }))
    writeFileSync(join(packaged, "legal", name), text);
  const { published, problems } = loadLegalMaterials(packaged);
  if (!published) throw new Error(problems.join("；"));
  return { ...published, problems };
};

describe("要同意的是哪一份", () => {
  const before = revisionOf(publishedWith());

  test.each(["terms.md", "privacy.md"] as const)(
    "%s 改一个字、版本号没换，也是另一份",
    (name) => {
      const after = publishedWith({
        [name]: FICTIONAL_LEGAL[name].replace("句子", "句孑"),
      });
      expect(after.version).toBe("1.0");
      expect(revisionOf(after)).not.toBe(before);
    },
  );

  test("换行方式和首尾空白不算改过", () => {
    const windows = (text: string) =>
      `\r\n${text.replaceAll("\n", "\r\n")}\r\n\r\n`;
    expect(
      revisionOf(
        publishedWith({
          "terms.md": windows(FICTIONAL_LEGAL["terms.md"]),
          "privacy.md": windows(FICTIONAL_LEGAL["privacy.md"]),
        }),
      ),
    ).toBe(before);
  });
});

test("写着只供测试的那一份照样公布，但说明它是测试用的", () => {
  const legal = publishedWith({
    "legal.yaml": `test_only: true
${FICTIONAL_LEGAL["legal.yaml"]}`,
  });
  expect(legal.testOnly).toBe(true);
  expect(legal.problems).toEqual([TEST_ONLY]);
  expect(publishedWith()).toMatchObject({ testOnly: false, problems: [] });
});

test("发版检查里的脚本拿 /api/legal 的答复去注册，服务器收", async () => {
  const published = publishedWith();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: new Hono().route("/api/legal", createLegalRoutes(published)).fetch,
  });
  try {
    const { legalVersion } = await agreedTerms(
      `http://127.0.0.1:${server.port}`,
    );
    const consent = createLegalConsent({} as never, published);
    expect(legalVersion).toBe(consent.revision);
    expect(consent.refusalOf(legalVersion)).toBeUndefined();
    expect(consent.refusalOf(published.version)).toBeDefined();
  } finally {
    await server.stop(true);
  }
});

test.each([
  "scripts/ci/device-clean-linux.sh",
  "../.github/workflows/image-variants.yml",
])("%s 自己拼的那一份也交 revision", async (file) => {
  const script = await Bun.file(join(import.meta.dir, "..", "..", file)).text();
  expect(script.match(/legalVersion: \.\w+/g)).toEqual([
    "legalVersion: .revision",
  ]);
});
