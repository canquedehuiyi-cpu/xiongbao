import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DEFAULT_SKIN, SKIN_IDS } from "@/skins/types";

/*
 * 默认皮肤（熊宝，`<html>` 上没有 `data-skin`）的色板和其他皮肤分开：
 *
 * - 共用的 `:root` / `.dark` 是「经典」皮肤的原外观（`skins/classic/skin.css` 不覆盖任何样式），
 *   默认皮肤改版不能顺带把经典的底色也换掉；
 * - 默认皮肤的色板挂在「不是任何一个已发布的其他皮肤」上，覆盖共用块里的每个颜色令牌。不能写成
 *   `:root:not([data-skin])`：浏览器缓存了一个这版已下线的皮肤名时，预绘制脚本会先把它写到 `<html>` 上，
 *   那一帧要画默认皮肤（G7 核对的就是这个），不能落到经典的中性灰；
 * - 鎏金这几个令牌只有默认皮肤有。组件里写的 `var(--gold, 原色)` 在别的皮肤上才会落到原色，
 *   金色不会漏进 openduet、opendots、openmuse 和经典。
 */

const styles = readFileSync(
  new URL("../src/styles.css", import.meta.url),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

/** 选择器恰好是 `selector` 的那些块里声明的自定义属性。 */
function declared(selector: string) {
  const tokens = new Map<string, string>();
  for (const block of styles.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    // 格式化工具会把长选择器折成几行：比较时不看空白。
    const prelude = (block[1].split(";").at(-1) ?? "").replace(/\s+/g, "");
    if (prelude !== selector.replace(/\s+/g, "")) continue;
    for (const token of block[2].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g))
      tokens.set(token[1], token[2].trim());
  }
  return tokens;
}

const chroma = (value: string | undefined) => {
  const match = value?.match(/^oklch\(\s*[\d.]+\s+([\d.]+)\s/);
  if (!match) throw new Error(`not an oklch colour: ${value}`);
  return Number(match[1]);
};

const GOLD = ["--gold", "--gold-soft", "--gold-line", "--cloud-ink"];

const shared = { light: declared(":root"), dark: declared(".dark") };
/** 默认皮肤的块：排除每一个已发布的其他皮肤，别的名字（含已下线的）都画默认外观。 */
const DEFAULT_SCOPE = `:root${SKIN_IDS.filter((id) => id !== DEFAULT_SKIN)
  .map((id) => `:not([data-skin="${id}"])`)
  .join("")}`;

const own = {
  light: declared(DEFAULT_SCOPE),
  dark: declared(`${DEFAULT_SCOPE}.dark`),
};

test("默认皮肤的色板排除的恰好是已发布的其他皮肤", () => {
  expect(own.light.size).toBeGreaterThan(0);
  expect(own.dark.size).toBeGreaterThan(0);
  expect(styles).not.toContain(":root:not([data-skin])");
});

describe.each(["light", "dark"] as const)("%s", (mode) => {
  test("鎏金令牌只在默认皮肤的块里", () => {
    for (const token of GOLD) {
      expect(shared[mode].has(token)).toBe(false);
      expect(own[mode].has(token)).toBe(true);
    }
  });

  test("共用块（经典的原外观）是中性灰，不带宣纸的暖色", () => {
    expect(chroma(shared[mode].get("--background"))).toBeLessThan(0.004);
    expect(chroma(shared[mode].get("--card"))).toBeLessThan(0.004);
  });

  test("默认皮肤覆盖共用块里的每个颜色令牌", () => {
    const missing = [...shared[mode].keys()].filter(
      (token) => !own[mode].has(token) && token !== "--radius",
    );
    expect(missing).toEqual([]);
  });
});

test("Tailwind 的 gold 色在没有鎏金令牌的皮肤上有退路", () => {
  const theme = declared("@theme inline");
  expect(theme.get("--color-gold")).toBe(
    "var(--gold, var(--muted-foreground))",
  );
  expect(theme.get("--color-gold-soft")).toBe("var(--gold-soft, transparent)");
  expect(theme.get("--color-gold-line")).toBe(
    "var(--gold-line, var(--border))",
  );
});
