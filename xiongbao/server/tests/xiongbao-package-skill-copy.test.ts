import { expect, test } from "bun:test";
import { loadTenantPackage } from "../src/tenant-package";

/*
 * 技能的标题和一句话简介，员工「设置」页的技能列表、技能页都会原样画出来（反重力审计 P1-5：员工设置页
 * 上写着「由原 system_prompt 全文降级而来」）。简介是给人读的：不写移植时的开发说明，也不写内部工具名。
 * 技能正文（instructions）是给模型看的，不在这里管。
 */
const loaded = await loadTenantPackage("../examples/xiongbao");

test("熊宝包里每条技能的简介都不带开发说明和内部名字", () => {
  for (const skill of loaded.skills) {
    for (const text of [skill.title, skill.summary]) {
      expect(text, skill.slug).not.toMatch(
        /system_prompt|降级而来|mcp__|propose_employee|list_staff/,
      );
      // 「锻码师 的完整人设」：名字和「的」之间多出来的空格是拼接留下的。
      expect(text, skill.slug).not.toMatch(/\p{Script=Han} 的/u);
    }
  }
});

test("熊宝包里每条技能的标题和简介都是中文（交付前审计：英文技能标题）", () => {
  for (const skill of loaded.skills) {
    expect(skill.title, skill.slug).toMatch(/\p{Script=Han}/u);
    expect(skill.summary ?? "", skill.slug).toMatch(/\p{Script=Han}/u);
  }
});
