import { IconChevronRight, IconFileCheck } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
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
  text: "《用户协议》或《隐私政策》的内容改过，这一条不再有效。",
  account: "当时的熊宝账号不是你现在绑定的这个，这一条不再有效。",
};

const when = (instant: string) =>
  new Date(instant).toLocaleString("zh-CN", {
    dateStyle: "long",
    timeStyle: "short",
  });

/** 设置 › 关于：自己什么时候、在哪里、同意了哪一版，现在还有没有效。没公布协议就没有这一行。 */
export function ConsentRecordsRow() {
  const { data: history, error } = useQuery(consentHistoryQueryOptions());
  const [open, setOpen] = useState(false);
  // 读不到也留着这一行：整行不见了，看起来就像没有这条记录。
  if (error && !history)
    return (
      <>
        <Separator />
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconFileCheck />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>我的同意记录</ItemTitle>
            <ItemDescription role="alert">{error.message}</ItemDescription>
          </ItemContent>
        </Item>
      </>
    );
  if (!history?.published) return null;
  const valid = history.records.find((record) => record.lapsed === null);
  return (
    <>
      <Separator />
      <Item
        // 还没同意现在这一版的（页面开着的时候刚公布或更新），点开就去确认，不是去看一张空表。
        render={
          history.due ? (
            <Link search={{ redirect: "/settings" }} to="/legal-consent" />
          ) : (
            <button onClick={() => setOpen(true)} type="button" />
          )
        }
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
              : "你还没有同意现在的版本，点这里去确认。"}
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
                熊宝手机端报来的记录，是它的服务器说你同意过。如果你没有在手机上同意过，请按《隐私政策》里的联系方式告诉我们，并附上请求编号，用来和熊宝手机端核对。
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
