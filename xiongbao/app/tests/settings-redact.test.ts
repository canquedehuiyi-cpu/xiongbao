import { describe, expect, test } from "bun:test";
import { redactDiagnostic } from "@/lib/settings/redact";

/*
 * 诊断详情的脱敏（spec §5.5：诊断详情给工具名、原因码、请求 ID，可复制，已脱敏）。两面都要守：密钥、令牌原文
 * 不出现；工具名、路径、主机名、文件名、请求 ID 原样留着，遮掉它们诊断详情就没用了。
 */

/** 一个签名段里带 `_`、`-` 的 JWT：头、载荷、签名。 */
const JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1LTEiLCJleHAiOjE3MDAwMDAwMDB9.Xy9_kQ2-Lm8_Pz4wRt7_Vb1n";

describe("原样保留", () => {
  for (const kept of [
    "工具：gmail_send_email_v2_beta",
    "工具：GOOGLEDRIVE_LIST_FILES_V2",
    "工具：GoogleDriveListFilesV2",
    "GET /api/v1/plugins/shared-use 失败",
    "连不上 foo2.internal.example.com",
    "附件 Q3_2024_financial_report.xlsx",
    "请求 ID：5f3a9c2e7b1d4a6f8e0c2b4d",
    "请求 ID：5F3A9C2E7B1D4A6F8E0C2B4D",
    "请求 ID：0b8c1e54-3f7a-4d2b-9c6e-1a2b3c4d5e6f",
    "请求 ID：req-7f3a 原因码：shared_not_approved",
    "原因码：capability_off",
    "工具：get_api_key、list_tokens",
    "模型：openai/gpt-5.6-terra",
    // 32 位的十六进制追踪 ID 是留着的最长一种（`looksRandom` 的门槛）。
    "追踪 ID：4bf92f3577b34da6a3ce929d0e0e4736",
    // 驼峰写的名字后面没有 `=`、`:` 和值，就只是名字（工具名、字段名），不遮。
    "工具：getSessionToken、refreshAccessToken",
    "primaryKeyId=42",
    // 驼峰规则只认凭据类的单数结尾：用量、上限和普通字段带着值也原样留着（审查 M1）。
    "usage inputTokens=812 outputTokens=96",
    "maxTokens: 4096",
    "objectKey=reports/q3.pdf",
    "queryKey: plugins",
    "sortKey: createdAt",
  ]) {
    test(kept, () => {
      expect(redactDiagnostic(kept)).toBe(kept);
    });
  }
});

describe("遮掉", () => {
  const cases: [string, string, string][] = [
    // [写法, 原文里的密钥, 期望的结果]
    [
      'JSON 键值 {"api_key":"abcd1234efgh"}',
      "abcd1234efgh",
      'JSON 键值 {"api_key":"***"}',
    ],
    ["{'access_token': 'zz99yy88'}", "zz99yy88", "{'access_token': '***'}"],
    ['{"password":"hunter two"}', "two", '{"password":"***"}'],
    ["password='hunter two' 之后", "hunter", "password='***' 之后"],
    ["csrf_token=abc123def", "abc123def", "csrf_token=***"],
    ["client_secret: s3cr3tvalue", "s3cr3tvalue", "client_secret: ***"],
    ["x_api_key=k-998877", "k-998877", "x_api_key=***"],
    ["X-Api-Key: 998877aa", "998877aa", "X-Api-Key: ***"],
    ["password=hunter2", "hunter2", "password=***"],
    [
      "Authorization: Bearer sk-live-1234567890abcdefABCDEF",
      "sk-live-1234567890abcdefABCDEF",
      "Authorization: Bearer ***",
    ],
    ["key AKIAIOSFODNN7EXAMPLE here", "AKIAIOSFODNN7EXAMPLE", "key *** here"],
    [
      "github_pat_11ABCDEFG0123456789_abcdefghijklmnop",
      "github_pat_11ABCDEFG0123456789",
      "***",
    ],
    ["ghp_a1B2c3D4e5F6g7H8i9J0", "a1B2c3D4e5F6g7H8i9J0", "***"],
    [
      "令牌 Zq9aB8cD7eF6gH5iJ4kL3mN2oP1qR0sT9uV8wX7y 失效",
      "Zq9aB8cD7eF6gH5iJ4kL3mN2oP1qR0sT9uV8wX7y",
      "令牌 *** 失效",
    ],
    ["wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMI", "***"],
    // JWT 签名段里有 `_`、`-`，长串规则在那里断开，每一截都不到 20 位；整个 JWT 单独认（终审 #48）。
    [`会话 ${JWT} 已过期`, "Lm8_Pz4wRt7_Vb1n", "会话 *** 已过期"],
    [`token=${JWT}`, "eyJzdWIiOiJ1LTEi", "token=***"],
    // 驼峰写的键名（终审 #49）。
    ["sessionToken=Ab12Cd34", "Ab12Cd34", "sessionToken=***"],
    ['{"accessToken":"zz99yy88"}', "zz99yy88", '{"accessToken":"***"}'],
    ["clientSecret: hunter2", "hunter2", "clientSecret: ***"],
    ["xApiKey=998877aa", "998877aa", "xApiKey=***"],
    ["apiKey=k9p8q7", "k9p8q7", "apiKey=***"],
    ["secretKey: s3cr3t", "s3cr3t", "secretKey: ***"],
    // 大写开头的键名（审查 M2：AWS、Go、C# 的 JSON 常这样写）。
    ["SessionToken=Ab12Cd34Ef", "Ab12Cd34Ef", "SessionToken=***"],
    ['{"SecretAccessKey": "hunter2"}', "hunter2", '{"SecretAccessKey": "***"}'],
    // 超过 32 位的纯十六进制按令牌遮（终审 #50：原来 33–39 位也留着，和注释说的不一样）。
    [
      "签名 0123456789abcdef0123456789abcdef0123 不对",
      "0123456789abcdef0123456789abcdef0123",
      "签名 *** 不对",
    ],
  ];
  for (const [input, secret, expected] of cases) {
    test(input, () => {
      const out = redactDiagnostic(input);
      expect(out).not.toContain(secret);
      expect(out).toBe(expected);
    });
  }
});
