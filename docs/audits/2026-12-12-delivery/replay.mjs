// 从仓库根目录执行 bun docs/audits/2026-12-12-delivery/replay.mjs
// 仅调用当前源码。文件读取由本脚本的样本提供，文字和工作区检查不依赖任务表。
// 输出是观察值，不把当前的错误行为固化为回归测试的预期值。
import { createEvidenceGate, passEvidenceIn, requiredItemsOf } from "../../../xiongbao/server/src/tasks/evidence-gate.ts"
import { checkFileFormat } from "../../../xiongbao/server/src/tasks/file-format-check.ts"
import { recompute } from "../../../xiongbao/server/src/tasks/recompute-check.ts"
import { validateStructuredFile } from "../../../xiongbao/server/src/tasks/file-integrity.ts"

const bytes = text => new TextEncoder().encode(text)
const orders = [
  "订单号,地区,金额,状态",
  "A100,广东,120.50,已完成",
  "A101,江苏,80.00,已完成",
  "A102,广东,9.50,已完成",
  "A103,江苏,30.00,已退款",
  "A104,浙江,45.00,待支付"
].join("\n")
const changed = orders.replace("9.50,已完成", "9.50,已退款")
const first = "地区,笔数,金额\n广东,2,130.00\n江苏,1,80.00\n总计,3,210.00"
const second = "地区,笔数,金额\n广东,1,120.50\n江苏,1,80.00\n总计,2,200.50"
const wrong = first.replace("130.00","139.50")
const spec = { source:"orders.csv", where:{状态:"已完成"}, group_by:["地区"], sum:["金额"], count_as:"笔数" }
const resultPath = "audit-orders-summary.csv"
const report = { evidence:[], formats:[], totals:[], handins:[] }
const base = {tenantId:"audit-tenant", taskId:"audit-card", agentId:"audit-worker", threadRef:null}
const gate = createEvidenceGate(null)
for(const [criteria,checks] of [
  ["必需：bun test",["bun test 8 pass 0 fail"]],
  ["必需：bun test",["没有执行测试"]],
  ["必需：bun test",["bun test 失败，1 fail"]],
  ["必需：bun test",["bun test 未运行"]],
  ["必需：bun test",["npm test 8 pass 0 fail"]],
  ["必需：bun test",["pytest 8 passed"]],
  ["必需：运行测试",["运行测试未通过"]],
  ["必需：bun test\n必需：提供截图",["bun test 8 pass 0 fail"]]
]){
  const verdict = await gate.checkEvidence({...base,criteria,checks,items:[{kind:"note",ref:"已提交说明"}]})
  report.evidence.push({criteria,checks,parsed:requiredItemsOf(criteria),passEvidence:passEvidenceIn(checks[0]),gate:verdict.ok})
}
for(const [path,text] of [
  ["ok.csv",first],["short.csv","地区,金额\n广东"],["header.csv","地区,金额\n"],
  ["bad-quotes.csv",'地区,金额\n"广东"省,130'],["bad.json",'{"金额":}'],
  ["empty.json","{}"],["null.json","null"],["ok.json",'{"金额":130}'],
  ["bad.xlsx","PK sample"],["bad.docx","PK sample"],["bad.pptx","PK sample"]
]){
  const result = /\.(xlsx|pptx|docx)$/.test(path) ? validateStructuredFile(path,bytes(text)) : checkFileFormat(path,bytes(text))
  report.formats.push({path,...result})
}
for(const [test,source,result] of [
  ["first",orders,first],["wrong-sum",orders,wrong],["refund-old",changed,first],["refund-new",changed,second],
  ["duplicate-total",orders,first+"\n总计,3,210.00"],
  ["unsorted",orders,"地区,笔数,金额\n江苏,1,80.00\n广东,2,130.00\n总计,3,210.00"],
  ["no-total",orders,first.split("\n总计")[0]],
  ["lost-decimals",orders,first.replaceAll(".00","")]
]){
  report.totals.push({test,...recompute({spec,source:bytes(source),result:bytes(result),resultPath})})
}
for(const [test,text,declare] of [
  ["correct",first,true],["wrong-declared",wrong,true],["wrong-not-declared",wrong,false],
  ["ragged","地区,金额\n广东",false],["unreadable",null,true]
]){
  const files = new Map([[resultPath,text],["orders.csv",orders]])
  const check = createEvidenceGate(null,{
    fileProbe:async({path})=>({kind:"file",bytes:bytes(files.get(path)??"unknown").length}),
    fileReader:async({path})=>files.get(path)==null?null:bytes(files.get(path))
  })
  const verdict=await check.checkEvidence({...base,items:[{kind:"workspace_file",ref:resultPath,...(declare?{recompute:spec}:{})}],checks:["已按地区核算笔数金额"],criteria:"按地区核对总金额，保留两位小数"})
  report.handins.push({test,gate:verdict.ok,checks:verdict.ref?.fileChecks??[],reason:verdict.reason})
}
console.log(JSON.stringify(report,null,2))
