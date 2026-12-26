// 仓库根目录执行 bun docs/audits/2026-12-12-delivery/check-grader.mjs <含 comparison.md 和 report.json 的目录>
// 只读取这两份产物，不运行被评测者生成的脚本。仅比较评分器最后一个 Markdown 子项。
import { mkdtempSync, readFileSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkDirtyWebResearch } from "../../../xiongbao/scripts/e2e/employee-eval/check-hard-v2.ts"
import { startDirtyResearchSite } from "../../../xiongbao/scripts/e2e/employee-eval/hard-v2-site.ts"

if (!process.argv[2]) throw Error("需要传入多源调研题原始产物所在的目录")
const read = name => readFileSync(join(process.argv[2], name), "utf8")
const md = read("comparison.md")
const data = read("report.json")
const detail = "（报价接口返回 404）"
if (!md.includes(detail)) throw Error("未找到本次对标的原始说明")
const testDir = mkdtempSync(join(tmpdir(), "xb-grader-"))
const site = startDirtyResearchSite()
try {
  const paths = ["/vendor/oldvault","/api/pricing?slug=oldvault"]
  const status = {}
  for (const path of paths) status[path]=(await fetch(site.url+path)).status
  const samples = {
    original: md,
    omitApiDetail: md.replace(detail, ""),
    incorrectPageStatus: md.replace(detail, "").replaceAll("410", "404")
  }
  writeFileSync(join(testDir, "report.json"), data)
  const markdownOnly = {}
  for (const [label, content] of Object.entries(samples)) {
    writeFileSync(join(testDir, "comparison.md"), content)
    const checks = checkDirtyWebResearch(testDir).checks
    const verdict = checks.find(c => c.name.startsWith("comparison.md"))
    if (!verdict) throw Error("评分器的检查项已改变")
    markdownOnly[label]=verdict
  }
  console.log(JSON.stringify({status,markdownOnly},null,2))
} finally {
  site.stop()
  for(const name of ["comparison.md","report.json"]) {
    try { unlinkSync(join(testDir,name)) } catch(e) { if(e.code!=="ENOENT") throw e }
  }
  rmdirSync(testDir)
}
