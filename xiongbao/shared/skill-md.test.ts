import { describe, expect, test } from "bun:test";
import {
  exportSkillMd,
  freeSkillSlug,
  importSkillMd,
  SKILL_MD_MAX_CHARS,
  SKILL_SLUG,
  skillSlugOf,
} from "./skill-md";

/*
 * 标准技能包的 SKILL.md 和这里的技能之间的换算。导入只是填表：所以这里钉住的是「填进去的是什么」和
 * 「告诉本人什么没过来」，尤其是 allowed-tools 永远不能被读成预先批准。
 */

const pack = (front: string, body: string) => `---\n${front}\n---\n${body}`;

describe("导入一份 SKILL.md", () => {
  test("name、description、标题和正文各归其位", () => {
    const read = importSkillMd(
      pack(
        "name: pdf-forms\ndescription: 填写 PDF 表单。用户给了一份 PDF 要填时用。",
        "\n# 填 PDF 表单\n\n第一步：读表单的字段。\n第二步：逐项填好。\n",
      ),
    );
    expect(read).toEqual({
      ok: true,
      skill: {
        slug: "pdf-forms",
        title: "填 PDF 表单",
        summary: "填写 PDF 表单。用户给了一份 PDF 要填时用。",
        // 标题已经是表单的一项，指令从它后面开始。
        instructions: "第一步：读表单的字段。\n第二步：逐项填好。",
      },
      notes: [],
    });
  });

  test("没有一级标题时用 name 当标题，正文整段是指令", () => {
    const read = importSkillMd(
      pack("name: tidy\ndescription: 整理", "## 步骤\n\n先列清单。"),
    );
    expect(read.ok && read.skill.title).toBe("tidy");
    expect(read.ok && read.skill.instructions).toBe("## 步骤\n\n先列清单。");
  });

  test("BOM 和 Windows 换行照读", () => {
    const read = importSkillMd(
      "\uFEFF---\r\nname: crlf\r\ndescription: x\r\n---\r\nbody\r\n",
    );
    expect(read.ok && read.skill.slug).toBe("crlf");
    expect(read.ok && read.skill.instructions).toBe("body");
  });

  test("前言的几种写法：引号、折叠和保留换行的多行值、列表、嵌套映射", () => {
    const read = importSkillMd(
      pack(
        [
          "name: 'quoted'",
          "description: >",
          "  第一行",
          "  第二行",
          "metadata:",
          "  author: someone",
          "  version: 1.0",
          "license: |",
          "  MIT",
          "allowed-tools:",
          "  - Bash",
          "  - Read",
        ].join("\n"),
        "做事。",
      ),
    );
    expect(read.ok).toBeTrue();
    if (!read.ok) return;
    expect(read.skill.slug).toBe("quoted");
    expect(read.skill.summary).toBe("第一行 第二行");
    expect(read.notes.some((note) => note.includes("MIT"))).toBeTrue();
    expect(
      read.notes.some((note) => note.includes("allowed-tools")),
    ).toBeTrue();
  });

  test("普通值和带引号的值折到下一行接着写，按空格接起来，不丢后半句", () => {
    const plain = importSkillMd(
      pack(
        "name: folded\ndescription: Use this skill when the user asks\n  to fill PDF forms or extract tables.\nlicense: MIT",
        "正文",
      ),
    );
    expect(plain.ok && plain.skill.summary).toBe(
      "Use this skill when the user asks to fill PDF forms or extract tables.",
    );
    expect(plain.ok && plain.notes.join()).toContain("MIT");
    const quoted = importSkillMd(
      pack('name: q2\ndescription: "第一半\n  第二半"', "正文"),
    );
    expect(quoted.ok && quoted.skill.summary).toBe("第一半 第二半");
  });

  test("只认正文开头的一级标题：代码块里的注释不是标题", () => {
    const read = importSkillMd(
      pack(
        "name: setup-env\ndescription: d",
        "先装依赖。\n\n```bash\n# install dependencies\nnpm ci\n```",
      ),
    );
    expect(read.ok && read.skill.title).toBe("setup-env");
    expect(read.ok && read.skill.instructions).toContain(
      "# install dependencies",
    );
  });

  test("双引号的值按 JSON 转义读，冒号和井号不截断", () => {
    const read = importSkillMd(
      pack('name: x1\ndescription: "用法: 先读 #1 再说 \\"好\\""', "正文"),
    );
    expect(read.ok && read.skill.summary).toBe('用法: 先读 #1 再说 "好"');
  });

  test("allowed-tools 不导入，并且明说不会当作预先批准", () => {
    for (const front of [
      "allowed-tools: Bash(git:*) Read",
      "allowed-tools: [Bash, Read]",
      "allowed-tools:\n  - Bash",
    ]) {
      const read = importSkillMd(
        pack(`name: risky\ndescription: d\n${front}`, "跑一下。"),
      );
      expect(read.ok).toBeTrue();
      if (!read.ok) continue;
      // 换出来的只有这四项：没有哪一项能把工具带进去。
      expect(Object.keys(read.skill).sort()).toEqual([
        "instructions",
        "slug",
        "summary",
        "title",
      ]);
      expect(read.notes).toContain(
        "它的 allowed-tools 没有导入，也不会当作预先批准：员工用到的每个工具照常按权限和审批来。",
      );
    }
  });

  test("name 不合这里的写法就改写，并说改成了什么", () => {
    const read = importSkillMd(
      pack("name: My_Skill v2\ndescription: d", "正文"),
    );
    expect(read.ok && read.skill.slug).toBe("my-skill-v2");
    expect(read.ok && read.notes[0]).toContain("my-skill-v2");
    expect(read.ok && read.notes[0]).toContain("My_Skill v2");
  });

  test("标准允许 64 个字符的 name，这里截到 40 个且不以连字符结尾", () => {
    const name = `${"a".repeat(39)}-${"b".repeat(20)}`;
    const read = importSkillMd(pack(`name: ${name}\ndescription: d`, "正文"));
    expect(read.ok).toBeTrue();
    if (!read.ok) return;
    expect(read.skill.slug).toBe("a".repeat(39));
    expect(SKILL_SLUG.test(read.skill.slug)).toBeTrue();
  });

  test("换不成命令名的 name 直接说清楚", () => {
    const read = importSkillMd(pack("name: 中文名\ndescription: d", "正文"));
    expect(read.ok).toBeFalse();
    expect(!read.ok && read.error).toContain("中文名");
  });

  test("description 超过 200 字：说明截短，完整的写进指令开头", () => {
    const long = "很".repeat(260);
    const read = importSkillMd(
      pack(`name: long\ndescription: ${long}`, "# 标题\n\n正文"),
    );
    expect(read.ok).toBeTrue();
    if (!read.ok) return;
    expect(read.skill.summary.length).toBe(200);
    expect(read.skill.summary.endsWith("…")).toBeTrue();
    expect(read.skill.instructions).toBe(`什么时候用：${long}\n\n正文`);
    expect(read.notes.some((note) => note.includes("200"))).toBeTrue();
  });

  test("没写 description 也能导入，说明留空并提一句", () => {
    const read = importSkillMd(pack("name: bare", "正文"));
    expect(read.ok && read.skill.summary).toBe("");
    expect(read.ok && read.notes.join()).toContain("description");
  });

  test("正文提到的随附文件说出来：它们没有导入", () => {
    const read = importSkillMd(
      pack(
        "name: with-files\ndescription: d",
        "先读 references/forms.md，再跑 `scripts/fill.py`。图在 (assets/logo.png)。",
      ),
    );
    expect(read.ok).toBeTrue();
    if (!read.ok) return;
    const note = read.notes.find((line) => line.includes("随附文件")) ?? "";
    expect(note).toContain("references/forms.md");
    expect(note).toContain("scripts/fill.py");
    expect(note).toContain("assets/logo.png");
  });

  test.each([
    ["没有前言", "# 只是一份 Markdown\n\n正文", "前言"],
    ["前言没结束", "---\nname: x\ndescription: y\n正文", "---"],
    ["没有 name", pack("description: y", "正文"), "name"],
    ["没有正文", pack("name: empty\ndescription: y", "\n\n"), "正文"],
  ])("读不了的说为什么：%s", (_label, text, words) => {
    const read = importSkillMd(text);
    expect(read.ok).toBeFalse();
    expect(!read.ok && read.error).toContain(words);
  });

  test("太大的文件不读", () => {
    const read = importSkillMd(
      pack("name: big\ndescription: d", "x".repeat(SKILL_MD_MAX_CHARS)),
    );
    expect(read.ok).toBeFalse();
  });
});

describe("导出成 SKILL.md", () => {
  const skill = {
    slug: "report-writer",
    title: "写周报",
    summary: "把一周的活攒成周报: 结论在前 # 不是注释",
    instructions: "第一步：读本周的提交。\n第二步：写三段。",
  };

  test("前言写 name 和 description，正文以标题开头", () => {
    expect(exportSkillMd(skill)).toBe(
      [
        "---",
        "name: report-writer",
        'description: "把一周的活攒成周报: 结论在前 # 不是注释"',
        "---",
        "",
        "# 写周报",
        "",
        "第一步：读本周的提交。",
        "第二步：写三段。",
        "",
      ].join("\n"),
    );
  });

  test("导出再导入，回到同一条技能", () => {
    const read = importSkillMd(exportSkillMd(skill));
    expect(read).toEqual({ ok: true, skill, notes: [] });
  });

  test("指令自己以一级标题开头时不再加一个", () => {
    const text = exportSkillMd({
      ...skill,
      instructions: "# 自带标题\n\n正文",
    });
    expect(text.match(/^# /gm)).toHaveLength(1);
  });

  test("没有说明时拿标题当 description（标准要求它必填）", () => {
    expect(exportSkillMd({ ...skill, summary: "" })).toContain(
      'description: "写周报"',
    );
  });
});

test("命令名的改写只留小写字母、数字和连字符", () => {
  expect(skillSlugOf("  Hello, World!  ")).toBe("hello-world");
  expect(skillSlugOf("--a--b--")).toBe("a-b");
});

test("命令名被占用时取下一个空着的，至多 40 个字符", () => {
  expect(freeSkillSlug("pdf", new Set())).toBe("pdf");
  expect(freeSkillSlug("pdf", new Set(["pdf"]))).toBe("pdf-2");
  expect(freeSkillSlug("pdf", new Set(["pdf", "pdf-2"]))).toBe("pdf-3");
  const long = "a".repeat(40);
  const next = freeSkillSlug(long, new Set([long]));
  expect(next).toBe(`${"a".repeat(38)}-2`);
  expect(SKILL_SLUG.test(next)).toBeTrue();
});
