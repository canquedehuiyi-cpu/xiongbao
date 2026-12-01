import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GENERATIVE_UI_DESIGN_SKILL } from "@/lib/copilot/generative-ui";
import { appConfig } from "@/lib/generated/application-config";
import {
  LIBRARY_LOWER,
  OLD_NAME,
  OLD_PRODUCT_LOWER,
} from "../../scripts/brand/guard/words";

const appSource = join(import.meta.dir, "../src");
const read = (path: string) => readFileSync(join(appSource, path), "utf8");

test("the generated-interface prompt names this delivery's product, not the old one", () => {
  expect(appConfig.brand.englishName).toBe("XiongBao Work");
  expect(GENERATIVE_UI_DESIGN_SKILL).toContain(
    "inside a sandboxed iframe in XiongBao Work's chat transcript",
  );
  expect(GENERATIVE_UI_DESIGN_SKILL).toContain(
    "PALETTE. XiongBao Work is neutral",
  );
  expect(GENERATIVE_UI_DESIGN_SKILL).not.toMatch(OLD_NAME);
});

test("the old orb logo is gone", () => {
  expect(
    existsSync(join(appSource, `assets/${OLD_PRODUCT_LOWER}-logo.png`)),
  ).toBe(false);
  expect(
    existsSync(
      join(appSource, `components/edition/${OLD_PRODUCT_LOWER}-logo.tsx`),
    ),
  ).toBe(false);
});

test("the banner no longer links to the old vendor", () => {
  const banner = read("components/layout/self-host-banner.tsx");
  expect(banner).not.toContain(`${LIBRARY_LOWER}.ai`);
  expect(banner).toContain("appConfig.brand.supportUrl");
});

test("admin hints show the XIONGBAO_ names and no protected word", () => {
  expect(read("components/manage/plugin-page.tsx")).toContain(
    "XIONGBAO_PUBLIC_URL",
  );
  expect(read("components/manage/plugin-page.tsx")).not.toMatch(OLD_NAME);
  expect(read("routes/_authed/_app/responsibilities.tsx")).toContain(
    "XIONGBAO_INBOUND_EMAIL_DOMAIN",
  );
});
