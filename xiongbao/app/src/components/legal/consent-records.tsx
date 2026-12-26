import { IconChevronRight, IconFileCheck } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import {
  type ConsentHistory,
  type ConsentRecord,
  consentHistoryQueryOptions,
} from "@/lib/legal/queries";

const WHERE: Record<ConsentRecord["via"], string> = {
  web: "在网页上同意",
  app: "在手机应用里同意",
  // 这边没有看到本人点，只收到熊宝手机端说他点了：照实写是谁说的。
  phone: "在熊宝手机端同意，由它的服务器报来",
};

const LAPSED: Record<NonNullable<ConsentRecord["lapsed"]>, string> = {
  version: "协议已经换了版本，这一条不再有效。",
  text: "协议的内容改过，这一条不再有效。",
  account: "当时的熊宝账号不是你现在绑定的这个，这一条不再有效。",
};

const when = (instant: string) =>
  new Date(instant).toLocaleString("zh-CN", {
    dateStyle: "long",
    timeStyle: "short",
  });

/** 以前同意过、现在又要问一次的人，先告诉他为什么。第一次同意的人没有这一句。 */
export function askedAgainBecause(history: ConsentHistory): string | null {
  if (!history.published || !history.due) return null;
  const [last] = history.records;
  switch (last?.lapsed) {
    case "version":
      return `你以前同意的是版本 ${last.version}，现在是版本 ${history.version}，请重新确认。`;
    case "text":
      return "这两份文本的内容改过，请重新确认。";
    case "account":
      return "你以前是用另一个熊宝账号在手机上同意的，和现在绑定的不是同一个，请重新确认。";
    default:
      return null;
  }
}

/** 设置 › 关于：自己什么时候、在哪里、同意了哪一版，现在还有没有效。没公布协议就没有这一行。 */
export function ConsentRecordsRow() {
  const { data: history } = useQuery(consentHistoryQueryOptions());
  const [open, setOpen] = useState(false);
  if (!history?.published) return null;
  const valid = history.records.find((record) => record.lapsed === null);
  return (
    <>
      <Separator />
      <Item
        render={<button onClick={() => setOpen(true)} type="button" />}
        size="sm"
      >
        <ItemMedia variant="icon">
          <IconFileCheck />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>我的同意记录</ItemTitle>
          <ItemDescription>
            {valid
              ? `版本 ${valid.version}，${when(valid.acceptedAt)} ${WHERE[valid.via]}。`
              : "你还没有同意现在的版本。"}
          </ItemDescription>
        </ItemContent>
        <ItemActions>
          <IconChevronRight className="size-4 text-muted-foreground" />
        </ItemActions>
      </Item>
      <Dialog onOpenChange={setOpen} open={open}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>我的同意记录</DialogTitle>
            <DialogDescription>
              这里是你同意《用户协议》和《隐私政策》的记录。记录写下后不会改动。
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="mt-4 flex flex-col gap-3 overflow-y-auto">
            {history.records.map((record) => (
              <RecordItem key={record.id} record={record} />
            ))}
            {history.records.some((record) => record.report) ? (
              <p className="text-muted-foreground text-sm">
                熊宝手机端报来的记录，可以用请求编号和它核对。如果你没有在手机上同意过，请按《隐私政策》里的联系方式告诉我们。
              </p>
            ) : null}
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}

function RecordItem({ record }: { record: ConsentRecord }) {
  const { report } = record;
  return (
    <Item size="sm" variant="muted">
      <ItemContent>
        <ItemTitle>版本 {record.version}</ItemTitle>
        <ItemDescription className="line-clamp-none">
          {when(record.acceptedAt)} {WHERE[record.via]}。
          {record.lapsed ? LAPSED[record.lapsed] : null}
        </ItemDescription>
        {report ? (
          <ItemDescription className="line-clamp-none break-all">
            请求编号 {report.requestId}，熊宝账号编号 {report.accountId}
            ，手机端记的时间 {when(report.agreedAt)}。
          </ItemDescription>
        ) : null}
      </ItemContent>
      <ItemActions>
        <span className="text-muted-foreground text-sm">
          {record.lapsed ? "已失效" : "有效"}
        </span>
      </ItemActions>
    </Item>
  );
}
