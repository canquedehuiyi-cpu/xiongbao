// The gate that keeps a commercial version from being built without real legal materials
// (legal-materials.mjs, shared/legal-materials.ts). Every value below is made up for the test and says so;
// none of them may be copied into a tenant package.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkLegalMaterials,
  readLegalFiles,
  validCreditCode,
} from "../../shared/legal-materials.ts";
import { isCommercial, legalReport } from "./legal-materials.mjs";

const root = join(import.meta.dir, "..", "..");
const NAME = "测试用虚构主体有限公司";
const EMAIL = "privacy@fictional-operator.cn";
/** Made valid by its own check character, so the rule is tested and no company's code is. */
const CODE = (() => {
  const body = "9900000099TESTAAA";
  const last = [..."0123456789ABCDEFGHJKLMNPQRTUWXY"].find((character) =>
    validCreditCode(
      `${body.replaceAll("S", "Q").replaceAll("I", "1")}${character}`,
    ),
  );
  return `${body.replaceAll("S", "Q").replaceAll("I", "1")}${last}`;
})();
const prose = (about) =>
  `# ${about}\n\n${NAME}按本文提供服务，联系邮箱 ${EMAIL}，也可以在设置里注销账号。\n\n${"这一段只是为了测试正文长度而写的句子。".repeat(40)}`;

const complete = () => ({
  settings: {
    version: "1.0",
    effective_date: "2027-03-01",
    operator: {
      name: NAME,
      credit_code: CODE,
      address: "测试市测试区测试路 1 号",
      contact_email: EMAIL,
      contact_phone: "",
    },
    icp_number: "京ICP备20998877号-1",
    police_number: "",
  },
  privacy: prose("隐私政策"),
  terms: prose("用户协议"),
});

const problemsWith = (change) => {
  const files = complete();
  change(files);
  return checkLegalMaterials(files).problems;
};

describe("what counts as real material", () => {
  test("a complete set passes, and is handed on as written", () => {
    const { problems, materials } = checkLegalMaterials(complete());
    expect(problems).toEqual([]);
    expect(materials?.operator).toEqual({
      name: NAME,
      creditCode: CODE,
      address: "测试市测试区测试路 1 号",
      contactEmail: EMAIL,
      contactPhone: null,
    });
    expect(materials?.policeNumber).toBeNull();
  });

  const cases = [
    ["no legal.yaml", (f) => (f.settings = undefined), "运营主体全称"],
    ["no privacy policy", (f) => (f.privacy = undefined), "隐私政策"],
    ["no terms", (f) => (f.terms = "  \n"), "用户协议"],
    ["no version", (f) => (f.settings.version = ""), "版本号"],
    [
      "a date that does not exist",
      (f) => (f.settings.effective_date = "2027-02-30"),
      "生效日期",
    ],
    [
      "a placeholder for the company",
      (f) => (f.settings.operator.name = "某某科技有限公司"),
      "占位内容",
    ],
    [
      "a company code with a wrong check character",
      (f) =>
        (f.settings.operator.credit_code = `${CODE.slice(0, 17)}${CODE[17] === "0" ? "1" : "0"}`),
      "统一社会信用代码",
    ],
    [
      "nothing to reach the company by",
      (f) => (f.settings.operator.contact_email = ""),
      "至少填一项",
    ],
    [
      "an address nobody receives mail at",
      (f) => (f.settings.operator.contact_email = "privacy@example.com"),
      "联系邮箱",
    ],
    [
      "a phone number that only counts up",
      (f) => (f.settings.operator.contact_phone = "12345678"),
      "联系电话",
    ],
    [
      "a filing number that is one digit repeated",
      (f) => (f.settings.icp_number = "京ICP备00000000号"),
      "ICP 备案号",
    ],
    [
      "a filing number written any other way",
      (f) => (f.settings.icp_number = "备案中"),
      "ICP 备案号",
    ],
    [
      "a slot left in a text",
      (f) => (f.terms += "\n\n争议由【公司所在地法院名称】管辖。"),
      "占位内容",
    ],
    [
      "a blank left in a text",
      (f) => (f.privacy += "\n\n保存期限为 ____ 天。"),
      "占位内容",
    ],
    ["a stub", (f) => (f.terms = `${NAME}用户协议`), "不足"],
    [
      "a text about another company",
      (f) => (f.privacy = f.privacy.replaceAll(NAME, "另一家公司")),
      "没有写明运营主体全称",
    ],
    [
      "a policy that never says how to close an account",
      (f) => (f.privacy = f.privacy.replaceAll("注销", "停用")),
      "没有写明怎样注销账号",
    ],
  ];
  test.each(cases)("%s is refused, by name", (_name, change, said) => {
    const problems = problemsWith(change);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join("\n")).toContain(said);
  });

  // Blanks as Chinese templates leave them, one to a line.
  test.each([
    "保存期限为 XX 天。",
    "注册地址：XX省XX市XX区XX路XX号",
    "由【　】负责处理。",
    "本协议自【】年【】月【】日起生效。",
    "争议由【●】人民法院管辖。",
    "由（　　）负责处理。",
    "联系人：【联系人】",
    "公司地址：【公司所在地】",
    "本协议由【公司名称】发布。",
    "本协议由<公司名称>发布。",
    "负责人：待定",
    "【待补充】",
    "【请填写联系电话】",
    "[此处插入第三方清单]",
  ])("a text that still says %s is refused", (line) => {
    expect(problemsWith((f) => (f.terms += `\n\n${line}\n`)).join()).toContain(
      "用户协议（terms.md）：正文里还有占位内容",
    );
  });

  // Wording real policies use, which a check for blanks must leave alone.
  test.each([
    "**【请您注意】本条与您有重大利害关系。**",
    "【请您务必审慎阅读、充分理解各条款内容】",
    "注册时我们会收集您的【手机号码】、【电子邮箱】和【IP 地址】。",
    "【生效日期】2027 年 3 月 1 日",
    "见[联系地址][1]和[公司地址](https://fictional-operator.cn/a)。\n\n[1]: https://fictional-operator.cn/a",
    "处于待确认状态的操作不会执行，会一直等待确认。",
    "如您代表某公司或其他组织使用本服务，您保证已获授权。",
    "我们会把手机号显示成 138××××0000。",
    "- [ ] 不同意\n- [x] 同意",
  ])("a text that says %s is not", (line) => {
    expect(problemsWith((f) => (f.terms += `\n\n${line}\n`))).toEqual([]);
  });

  test.each([
    ["address", "XX省XX市XX区XX路XX号"],
    ["address", "待定"],
    ["address", "暂无"],
    ["address", "无"],
    ["address", "-"],
    ["address", "***"],
    ["name", "XX科技有限公司"],
    ["name", "【公司名称】"],
  ])("an operator %s of %s is refused", (field, written) => {
    expect(
      problemsWith((f) => (f.settings.operator[field] = written)).join("\n"),
    ).toContain(`「${written}」是占位内容`);
  });

  test.each([
    "蜀ICP备2098018877号-1",
    "川ICP备20980188号",
    "黔ICP备2098018877号",
    "滇ICP备2098018877号-1",
    "陇ICP备2098018877号",
    "京ICP证098877号",
    "粤B2-20980188-18",
    "浙B2-20980188",
  ])("the filing number %s is one the register writes", (written) => {
    expect(problemsWith((f) => (f.settings.icp_number = written))).toEqual([]);
  });

  test("so is a police number with the province's other character", () => {
    expect(
      problemsWith(
        (f) => (f.settings.police_number = "滇公网安备53019902000188号"),
      ),
    ).toEqual([]);
  });

  test.each([
    "010-50271836",
    "（010）50271836",
    "010－50271836",
    "０１０–50271836",
    "010-50271836 转 801",
    "+86 138 0271 5836",
    "95088",
  ])("the phone number %s is one", (written) => {
    expect(
      problemsWith((f) => (f.settings.operator.contact_phone = written)),
    ).toEqual([]);
  });

  test("a phone is found in the text however the text spaces it", () => {
    const files = complete();
    files.settings.operator.contact_email = "";
    files.settings.operator.contact_phone = "010-50271836";
    files.privacy = files.privacy.replace(EMAIL, "（010）5027 1836");
    expect(checkLegalMaterials(files).problems).toEqual([]);
    files.privacy = files.privacy.replace("5027 1836", "5027 1837");
    expect(checkLegalMaterials(files).problems).toEqual([
      "隐私政策（privacy.md）：正文里没有写明联系方式",
    ]);
  });

  test("a value YAML has already turned into a number is refused, not guessed back", () => {
    const { settings } = complete();
    for (const [field, change] of [
      ["版本号", { version: 1.1 }],
      [
        "联系电话",
        { operator: { ...settings.operator, contact_phone: 1050271836 } },
      ],
      [
        "统一社会信用代码",
        { operator: { ...settings.operator, credit_code: 99e16 } },
      ],
    ])
      expect(problemsWith((f) => Object.assign(f.settings, change))).toEqual([
        expect.stringMatching(new RegExp(`${field}.*加上英文引号`)),
      ]);
  });

  test("a Markdown link and a rule across the page are not slots", () => {
    expect(
      problemsWith((f) => {
        f.terms += "\n\n___\n\n见[联系地址](https://fictional-operator.cn/a)。";
      }),
    ).toEqual([]);
  });
});

describe("the gate", () => {
  const made = [];
  afterEach(() => {
    for (const directory of made.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });
  const packageWith = (files) => {
    const directory = mkdtempSync(join(tmpdir(), "legal-materials-"));
    made.push(directory);
    mkdirSync(join(directory, "legal"));
    for (const [name, text] of Object.entries(files))
      writeFileSync(join(directory, "legal", name), text);
    return directory;
  };
  const gate = (...args) =>
    spawnSync(process.execPath, ["scripts/ci/legal-materials.mjs", ...args], {
      cwd: root,
      encoding: "utf8",
    });

  test("only an -rc is not commercial", () => {
    for (const tag of ["v1.0.0", "device-v1.0.0", "v1.0.0-rc.0", "", undefined])
      expect(isCommercial(tag)).toBe(true);
    for (const tag of ["v1.0.0-rc.1", "device-v0.2.29-rc.12"])
      expect(isCommercial(tag)).toBe(false);
  });

  test("stops a commercial tag and lets an -rc go on, saying the same list", () => {
    const empty = packageWith({});
    const sold = gate("v1.0.0", empty);
    expect(sold.status).toBe(1);
    expect(sold.stdout).toContain("::error::法律材料 隐私政策（privacy.md）");
    const candidate = gate("device-v1.0.0-rc.1", empty);
    expect(candidate.status).toBe(0);
    expect(candidate.stdout).not.toContain("::error::");
    expect(candidate.stdout).toContain(
      "::warning::法律材料 隐私政策（privacy.md）",
    );
  });

  test("lets a commercial tag go on with a complete set, read from the files as a person writes them", () => {
    const { settings, privacy, terms } = complete();
    const directory = packageWith({
      // Unquoted, as YAML invites, where nothing is lost by it.
      "legal.yaml": Bun.YAML.stringify(settings, null, 2).replace(
        /effective_date: .*/,
        "effective_date: 2027-03-01",
      ),
      "privacy.md": privacy,
      "terms.md": terms,
    });
    const passed = gate("v1.0.0", directory);
    expect(passed.stdout).toBe("法律材料齐全，可以构建正式版。\n");
    expect(passed.status).toBe(0);
  });

  test("a set that says it is only for testing never goes into a commercial version", () => {
    const { settings, privacy, terms } = complete();
    const packaged = (test_only) =>
      packageWith({
        "legal.yaml": Bun.YAML.stringify({ ...settings, test_only }, null, 2),
        "privacy.md": privacy,
        "terms.md": terms,
      });
    for (const tag of ["v1.0.0", "device-v1.0.0"]) {
      const sold = gate(tag, packaged(true));
      expect(sold.stdout).toContain("::error::法律材料 这一份写着只供测试");
      expect(sold.status).toBe(1);
      // Written so that nobody can tell what was meant: stopped too, not taken for "no".
      expect(gate(tag, packaged("true")).stdout).toContain(
        "只供测试（test_only）：只能写 true 或 false",
      );
      expect(gate(tag, packaged("true")).status).toBe(1);
      expect(gate(tag, packaged(false)).status).toBe(0);
    }
    expect(gate("v1.0.0-rc.1", packaged(true)).status).toBe(0);
  });

  test("keeps a value with a line break in it on one line", () => {
    const { lines } = legalReport("v1.0.0", ["名称：「一\n::notice::二」"]);
    expect(lines[0]).toBe("::error::法律材料 名称：「一 ::notice::二」");
  });

  test("runs before anything is installed", () => {
    const bare = mkdtempSync(join(tmpdir(), "legal-bare-"));
    made.push(bare);
    for (const file of [
      "scripts/ci/legal-materials.mjs",
      "shared/legal-materials.ts",
      "examples/xiongbao/legal/legal.yaml",
    ])
      cpSync(join(root, file), join(bare, file), { recursive: true });
    const result = spawnSync(
      process.execPath,
      ["scripts/ci/legal-materials.mjs", "v1.0.0-rc.1"],
      { cwd: bare, encoding: "utf8" },
    );
    expect([result.status, result.stderr]).toEqual([0, ""]);
  });

  test("the repository invents nothing: a value is either empty or passes the check", () => {
    const files = readLegalFiles(join(root, "examples", "xiongbao"));
    const { problems } = checkLegalMaterials(files);
    // While the company has not supplied them, every problem is about something absent.
    for (const problem of problems)
      expect(problem).toMatch(/还没有填写|还没有正文|至少填一项/);
    for (const text of ["privacy.md", "terms.md"])
      if (problems.some((problem) => problem.includes(text)))
        expect(
          existsSync(join(root, "examples", "xiongbao", "legal", text)),
        ).toBe(false);
  });
});

describe("both release workflows ask it first", () => {
  test.each(["release.yml", "device-release.yml"])("%s", (file) => {
    const workflow = Bun.YAML.parse(
      readFileSync(join(root, "..", ".github", "workflows", file), "utf8"),
    );
    const steps = workflow.jobs["tag-check"].steps;
    const at = steps.findIndex((step) => step.id === "legal");
    const step = steps[at];
    expect(step.run).toBe('bun scripts/ci/legal-materials.mjs "$TAG"');
    expect(step.env.TAG).toBe("${" + "{ steps.tag.outputs.tag }}");
    // Nothing makes it optional: no condition, a dry run included, and no going on after a failure.
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
    expect(steps.findIndex((each) => each.id === "tag")).toBeLessThan(at);
    expect(
      steps.slice(0, at).some((each) => each.uses?.includes("setup-bun")),
    ).toBe(true);
    // Every other job waits for this one, directly or through another.
    const waits = (name, seen = new Set()) => {
      if (name === "tag-check") return true;
      if (seen.has(name)) return false;
      seen.add(name);
      return [workflow.jobs[name].needs ?? []]
        .flat()
        .some((each) => waits(each, seen));
    };
    for (const name of Object.keys(workflow.jobs))
      expect(waits(name), name).toBe(true);
  });
});
