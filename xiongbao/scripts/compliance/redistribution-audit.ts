import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parse } from "yaml";

/**
 * 商用再分发合规清查脚本（路线图 T-17）：
 *
 * 1. 扫描 `capability-lock.yaml`，统计 `redistributable: true` 与 `redistributable: false` /
 *    `license: "unspecified"` 条目分布；
 * 2. 扫描随仓分发的租户品牌包（默认 `examples/xiongbao`）的 `capability-manifest.yaml`、
 *    `skills.yaml` 与 `skills/` 目录，精准检出任何标记为 `redistributable: false` 或命中锁文件
 *    不可再分发清单的条目；
 * 3. 支持 `--json` 输出结构化清单与 `--strict`（发现已打包非再分发能力时以非零退出码阻断发布）。
 */

export type LockComplianceEntry = {
  slug: string;
  kind: string;
  channel: string;
  license: string;
  redistributable: boolean;
  source: string;
};

export type PackageCapabilityLeak = {
  packageDir: string;
  detectedVia: "capability-manifest" | "skills-yaml" | "skills-dir";
  slug: string;
  kind: string;
  license: string;
  source: string;
};

export type RedistributionAuditReport = {
  totalLockEntries: number;
  redistributableCount: number;
  nonRedistributableCount: number;
  unspecifiedLicenseCount: number;
  byChannel: Record<
    string,
    { total: number; redistributable: number; nonRedistributable: number }
  >;
  redistributableSlugs: string[];
  checkedPackages: string[];
  packageLeaks: PackageCapabilityLeak[];
  cleanForRedistribution: boolean;
};

/** 解析 `capability-lock.yaml` 与分发品牌包，清点再分发合规状态。 */
export function auditRedistributionCompliance(options: {
  lockfilePath: string;
  packageDirs?: readonly string[];
}): RedistributionAuditReport {
  const raw = readFileSync(options.lockfilePath, "utf8");
  const parsed = parse(raw) as { entries?: unknown };
  const entries = Array.isArray(parsed?.entries)
    ? (parsed.entries as Record<string, unknown>[])
    : [];

  const byChannel: RedistributionAuditReport["byChannel"] = {};
  const nonRedistributableBySlug = new Map<string, LockComplianceEntry>();
  const redistributableSlugs: string[] = [];
  let redistributableCount = 0;
  let nonRedistributableCount = 0;
  let unspecifiedLicenseCount = 0;

  for (const row of entries) {
    const slug = typeof row.slug === "string" ? row.slug : "";
    const kind = typeof row.kind === "string" ? row.kind : "unknown";
    const channel = typeof row.channel === "string" ? row.channel : "unknown";
    const license =
      typeof row.license === "string" ? row.license : "unspecified";
    const redistributable = row.redistributable === true;
    const source = typeof row.source === "string" ? row.source : "";
    if (!slug) continue;

    let bucket = byChannel[channel];
    if (!bucket) {
      bucket = {
        total: 0,
        redistributable: 0,
        nonRedistributable: 0,
      };
      byChannel[channel] = bucket;
    }
    bucket.total += 1;

    if (license.trim().toLowerCase() === "unspecified") {
      unspecifiedLicenseCount += 1;
    }

    if (redistributable) {
      redistributableCount += 1;
      bucket.redistributable += 1;
      redistributableSlugs.push(slug);
    } else {
      nonRedistributableCount += 1;
      bucket.nonRedistributable += 1;
      nonRedistributableBySlug.set(slug, {
        slug,
        kind,
        channel,
        license,
        redistributable,
        source,
      });
    }
  }

  const checkedPackages: string[] = [];
  const packageLeaks: PackageCapabilityLeak[] = [];

  for (const pkgDir of options.packageDirs ?? []) {
    if (!existsSync(pkgDir)) continue;
    checkedPackages.push(pkgDir);
    const seenSlugs = new Set<string>();

    // 1. 直接审计租户包内 `capability-manifest.yaml`（每个打包能力的权威许可来源）
    const manifestPath = join(pkgDir, "capability-manifest.yaml");
    if (existsSync(manifestPath)) {
      const manifest = parse(readFileSync(manifestPath, "utf8"));
      if (Array.isArray(manifest)) {
        for (const item of manifest as Record<string, unknown>[]) {
          const slug = typeof item.slug === "string" ? item.slug : "";
          if (!slug || item.redistributable === true) continue;
          seenSlugs.add(slug);
          packageLeaks.push({
            packageDir: pkgDir,
            detectedVia: "capability-manifest",
            slug,
            kind: typeof item.kind === "string" ? item.kind : "unknown",
            license:
              typeof item.license === "string" ? item.license : "unspecified",
            source: typeof item.source === "string" ? item.source : "",
          });
        }
      }
    }

    // 2. 交叉核对 `skills.yaml`
    const skillsYamlPath = join(pkgDir, "skills.yaml");
    if (existsSync(skillsYamlPath)) {
      const parsedSkills = parse(readFileSync(skillsYamlPath, "utf8")) as {
        skills?: unknown;
      };
      const list = Array.isArray(parsedSkills?.skills)
        ? (parsedSkills.skills as Record<string, unknown>[])
        : [];
      for (const item of list) {
        const slug = typeof item.slug === "string" ? item.slug : "";
        if (!slug || seenSlugs.has(slug)) continue;
        const porting =
          item._porting && typeof item._porting === "object"
            ? (item._porting as Record<string, unknown>)
            : null;
        const ownRedist = porting?.redistributable;
        const ownNonRedistributable =
          ownRedist === false ||
          (typeof ownRedist === "string" &&
            ownRedist.trim().toLowerCase() === "false");
        if (ownNonRedistributable) {
          seenSlugs.add(slug);
          packageLeaks.push({
            packageDir: pkgDir,
            detectedVia: "skills-yaml",
            slug,
            kind: typeof porting?.kind === "string" ? porting.kind : "skill",
            license:
              typeof porting?.license === "string"
                ? porting.license
                : "unspecified",
            source: typeof porting?.source === "string" ? porting.source : "",
          });
          continue;
        }
        // 包里这条自己声明了可再分发（熊宝自写的 `skill-creator` 和锁文件里官方插件同名）：以它自己的声明为准，
        // 不按同名的锁文件条目算泄漏。
        const ownRedistributable =
          ownRedist === true ||
          (typeof ownRedist === "string" &&
            ownRedist.trim().toLowerCase() === "true");
        const blocked = ownRedistributable
          ? undefined
          : nonRedistributableBySlug.get(slug);
        if (blocked) {
          seenSlugs.add(slug);
          packageLeaks.push({
            packageDir: pkgDir,
            detectedVia: "skills-yaml",
            slug,
            kind: blocked.kind,
            license: blocked.license,
            source: blocked.source,
          });
        }
      }
    }

    // 3. 交叉核对 `skills/` 子目录与文件
    const skillsDir = join(pkgDir, "skills");
    if (existsSync(skillsDir)) {
      for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
        const slug = entry.isDirectory()
          ? entry.name
          : basename(entry.name).replace(/\.(md|yaml)$/, "");
        if (!slug || seenSlugs.has(slug)) continue;
        const blocked = nonRedistributableBySlug.get(slug);
        if (blocked) {
          seenSlugs.add(slug);
          packageLeaks.push({
            packageDir: pkgDir,
            detectedVia: "skills-dir",
            slug,
            kind: blocked.kind,
            license: blocked.license,
            source: blocked.source,
          });
        }
      }
    }
  }

  return {
    totalLockEntries: entries.length,
    redistributableCount,
    nonRedistributableCount,
    unspecifiedLicenseCount,
    byChannel,
    redistributableSlugs: redistributableSlugs.sort(),
    checkedPackages,
    packageLeaks,
    cleanForRedistribution: packageLeaks.length === 0,
  };
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..", "..");
  const strict = process.argv.includes("--strict");
  const json = process.argv.includes("--json");
  const report = auditRedistributionCompliance({
    lockfilePath: join(root, "capability-lock.yaml"),
    packageDirs: [join(root, "examples", "xiongbao")],
  });
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `capability-lock.yaml: total=${report.totalLockEntries}, redistributable=${report.redistributableCount}, nonRedistributable=${report.nonRedistributableCount}, unspecifiedLicense=${report.unspecifiedLicenseCount}`,
    );
    console.log(
      `shipped packages checked=${report.checkedPackages.length}, leaks=${report.packageLeaks.length}`,
    );
  }
  if (strict && !report.cleanForRedistribution) {
    process.exit(1);
  }
}
