import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditRedistributionCompliance } from "../../scripts/compliance/redistribution-audit";
import {
  extractDirectoryGroups,
  isAllowedByChannelGroups,
  normalizeOrgGroups,
} from "../src/auth/org-groups";
import {
  hasLicenseFeature,
  resolveLicenseState,
  signLicenseToken,
  verifyLicenseToken,
} from "../src/licensing/license";

/**
 * 路线图 T-17 单元测试（无数据库依赖）：
 * 1. Ed25519 离线商业授权签发、验签、篡改拒绝、宽限期、过期、席位超限与特性开关；
 * 2. 组织/部门群组归一化、频道 `allowed_groups` 判定（管理员/全员通配/部门交集）与 OIDC/IM 声明提取；
 * 3. `redistribution-audit.ts` 实测扫描 `capability-lock.yaml` 与随仓租户包。
 */

const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

describe("T-17 Ed25519 offline commercial license verification", () => {
  const basePayload = {
    version: 1 as const,
    licenseId: "lic-acme-2026",
    customer: "Acme Corp",
    edition: "enterprise" as const,
    seats: 50,
    issuedAt: "2026-01-01T00:00:00Z",
    expiresAt: "2027-01-01T00:00:00Z",
    graceDays: 7,
    features: ["multi_replica_ha", "scim_rbac", "department_billing"],
  };

  test("signs, verifies, and rejects tampered tokens or mismatched keys", () => {
    const token = signLicenseToken(basePayload, privateKey);
    const verified = verifyLicenseToken(token, publicKey);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.payload.customer).toBe("Acme Corp");
      expect(verified.payload.seats).toBe(50);
    }

    // 篡改载荷后签名必须失效
    const [prefix, _payloadB64, sigB64] = token.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...basePayload, seats: 9999 }),
      "utf8",
    ).toString("base64url");
    const tampered = `${prefix}.${tamperedPayload}.${sigB64}`;
    expect(verifyLicenseToken(tampered, publicKey).ok).toBe(false);

    // 另一把公钥必须拒绝
    const other = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    expect(verifyLicenseToken(token, other.publicKey).ok).toBe(false);
    expect(verifyLicenseToken("bad-token", publicKey).ok).toBe(false);
  });

  test("resolves community fallback, active, grace, expired, and seat-exceeded states", () => {
    const community = resolveLicenseState({}, 10);
    expect(community.status).toBe("community_unlicensed");
    expect(community.valid).toBe(true);
    expect(hasLicenseFeature(community, "multi_replica_ha")).toBe(true);

    const enforcedMissing = resolveLicenseState(
      { XIONGBAO_LICENSE_ENFORCE: "on" },
      10,
    );
    expect(enforcedMissing.status).toBe("missing");
    expect(enforcedMissing.valid).toBe(false);
    expect(hasLicenseFeature(enforcedMissing, "multi_replica_ha")).toBe(false);

    const token = signLicenseToken(basePayload, privateKey);
    const env = {
      XIONGBAO_LICENSE_KEY: token,
      XIONGBAO_LICENSE_PUBLIC_KEY: publicKey,
      XIONGBAO_LICENSE_ENFORCE: "on",
    };

    const active = resolveLicenseState(
      env,
      42,
      Date.parse("2026-06-01T00:00:00Z"),
    );
    expect(active.status).toBe("active");
    expect(active.valid).toBe(true);
    expect(active.seats).toEqual({ limit: 50, used: 42, exceeded: false });
    expect(hasLicenseFeature(active, "scim_rbac")).toBe(true);
    expect(hasLicenseFeature(active, "unknown_flag")).toBe(false);

    const seatExceeded = resolveLicenseState(
      env,
      51,
      Date.parse("2026-06-01T00:00:00Z"),
    );
    expect(seatExceeded.status).toBe("seat_limit_exceeded");
    expect(seatExceeded.valid).toBe(false);
    expect(seatExceeded.seats.exceeded).toBe(true);

    const grace = resolveLicenseState(
      env,
      10,
      Date.parse("2027-01-04T00:00:00Z"),
    );
    expect(grace.status).toBe("grace");
    expect(grace.valid).toBe(true);

    // 宽限期内若超出席位上限，仍必须拒绝（不得借宽限期绕过席位上限）
    const graceOverSeats = resolveLicenseState(
      env,
      51,
      Date.parse("2027-01-04T00:00:00Z"),
    );
    expect(graceOverSeats.status).toBe("seat_limit_exceeded");
    expect(graceOverSeats.valid).toBe(false);
    expect(graceOverSeats.seats.exceeded).toBe(true);
    expect(hasLicenseFeature(graceOverSeats, "scim_rbac")).toBe(false);

    const expired = resolveLicenseState(
      env,
      10,
      Date.parse("2027-01-10T00:00:00Z"),
    );
    expect(expired.status).toBe("expired");
    expect(expired.valid).toBe(false);
  });
});

describe("T-17 org-groups RBAC & directory claim extraction", () => {
  test("normalizes groups and enforces channels.allowed_groups semantics", () => {
    expect(
      normalizeOrgGroups([" Finance ", "legal", "FINANCE", "", "  "]),
    ).toEqual(["Finance", "legal"]);

    // 空数组与 all / * 放行普通成员
    expect(isAllowedByChannelGroups([], { role: "user", groups: [] })).toBe(
      true,
    );
    expect(
      isAllowedByChannelGroups(["ALL"], { role: "user", groups: [] }),
    ).toBe(true);
    expect(isAllowedByChannelGroups(["*"], { role: "user", groups: [] })).toBe(
      true,
    );

    // 部门限定：大小写不敏感交集放行，非所属部门拒绝，管理员始终放行
    expect(
      isAllowedByChannelGroups(["finance", "legal"], {
        role: "user",
        groups: ["FINANCE"],
      }),
    ).toBe(true);
    expect(
      isAllowedByChannelGroups(["finance", "legal"], {
        role: "user",
        groups: ["engineering"],
      }),
    ).toBe(false);
    expect(
      isAllowedByChannelGroups(["finance", "legal"], {
        role: "admin",
        groups: [],
      }),
    ).toBe(true);
  });

  test("extracts groups from OIDC / SAML / IM directory claims", () => {
    expect(
      extractDirectoryGroups({
        groups: ["Engineering", "platform"],
        departments: "Finance; Legal , engineering",
        department_names: [{ name: "Ops" }, { department_name: "HR" }],
      }),
    ).toEqual(["Engineering", "Finance", "HR", "Legal", "Ops", "platform"]);
  });
});

describe("T-17 commercial redistribution compliance scanner", () => {
  test("audits real capability-lock.yaml and finds the shipped package clean", () => {
    const repoRoot = join(import.meta.dir, "..", "..");
    const report = auditRedistributionCompliance({
      lockfilePath: join(repoRoot, "capability-lock.yaml"),
      packageDirs: [join(repoRoot, "examples", "xiongbao")],
    });
    expect(report.totalLockEntries).toBeGreaterThan(500);
    expect(report.redistributableCount).toBeGreaterThan(0);
    expect(report.nonRedistributableCount).toBeGreaterThan(0);
    expect(report.redistributableCount + report.nonRedistributableCount).toBe(
      report.totalLockEntries,
    );
    expect(report.checkedPackages).toHaveLength(1);
    // 默认包已剥离全部不可再分发条目（T-15/16/17），CI 里 --strict 也守着这一点。
    expect(report.packageLeaks).toEqual([]);
    expect(report.cleanForRedistribution).toBe(true);
  });

  test("flags packaged skills.yaml entries marked _porting.redistributable: false even when absent from lockfile", () => {
    const dir = mkdtempSync(join(tmpdir(), "t17-audit-"));
    try {
      const lockfile = join(dir, "capability-lock.yaml");
      writeFileSync(lockfile, "entries: []\n", "utf8");
      writeFileSync(
        join(dir, "skills.yaml"),
        [
          "skills:",
          "  - slug: custom-proprietary-skill",
          "    _porting:",
          "      source: vendor-private",
          "      license: Proprietary",
          "      redistributable: false",
        ].join("\n"),
        "utf8",
      );
      const report = auditRedistributionCompliance({
        lockfilePath: lockfile,
        packageDirs: [dir],
      });
      expect(report.cleanForRedistribution).toBe(false);
      expect(report.packageLeaks).toEqual([
        {
          packageDir: dir,
          detectedVia: "skills-yaml",
          slug: "custom-proprietary-skill",
          kind: "skill",
          license: "Proprietary",
          source: "vendor-private",
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
