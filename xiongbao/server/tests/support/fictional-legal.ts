import { validCreditCode } from "../../../shared/legal-materials";

/** 虚构的主体和正文，只为了让检查通过，和 `scripts/ci/legal-materials.test.mjs` 里的一样。 */
export const FICTIONAL_LEGAL = (() => {
  const name = "测试用虚构主体有限公司";
  const email = "privacy@fictional-operator.cn";
  const stem = "9900000099TE1TAAA".replaceAll("I", "1");
  const code = [..."0123456789ABCDEFGHJKLMNPQRTUWXY"]
    .map((last) => `${stem}${last}`)
    .find(validCreditCode);
  const prose = (about: string) =>
    `# ${about}\n\n${name}按本文提供服务，联系邮箱 ${email}，也可以在设置里注销账号。\n\n${"这一段只是为了测试正文长度而写的句子。".repeat(40)}`;
  return {
    "legal.yaml": `version: "1.0"
effective_date: "2027-03-01"
operator:
  name: ${name}
  credit_code: "${code}"
  address: 测试市测试区测试路 1 号
  contact_email: ${email}
  contact_phone: ""
icp_number: 京ICP备20998877号-1
police_number: ""
`,
    "privacy.md": prose("隐私政策"),
    "terms.md": prose("用户协议"),
  };
})();
