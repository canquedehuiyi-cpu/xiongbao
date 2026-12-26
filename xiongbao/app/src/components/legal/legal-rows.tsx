import {
  IconBuilding,
  IconCertificate,
  IconChevronRight,
  IconFileText,
  IconShieldLock,
  IconUserX,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment, useState } from "react";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { closureStatusQueryOptions } from "@/lib/closure/queries";
import { LEGAL_TITLES, legalSummaryQueryOptions } from "@/lib/legal/queries";
import { useSettingsAudience } from "@/lib/settings/audience";
import { CloseAccountDialog } from "./close-account-dialog";
import { ConsentRecordsRow } from "./consent-records";
import { ICP_LOOKUP, POLICE_LOOKUP } from "./legal-links";

const TEXTS = [
  {
    document: "privacy",
    icon: IconShieldLock,
    about: "收集哪些信息、怎样使用和保存，以及怎样联系我们。",
  },
  {
    document: "terms",
    icon: IconFileText,
    about: "使用这项服务时双方的约定。",
  },
] as const;

/**
 * 设置 › 关于 里的两份文本和备案号。团队版没公布时对着两份文本说一句「还没有公布」：让人知道该有，而不是找不到。
 * 个人版只有本人在用，没公布就不画。
 */
export function LegalRows() {
  const { data: legal } = useQuery(legalSummaryQueryOptions());
  const { edition } = useSettingsAudience();
  if (!legal || (!legal.published && edition !== "team")) return null;
  const filings = legal.published
    ? [
        { number: legal.icpNumber, title: "ICP 备案号", href: ICP_LOOKUP },
        ...(legal.policeNumber
          ? [
              {
                number: legal.policeNumber,
                title: "公安联网备案号",
                href: POLICE_LOOKUP,
              },
            ]
          : []),
      ]
    : [];
  return (
    <>
      {TEXTS.map(({ document, icon: Icon, about }) => (
        <Fragment key={document}>
          <Separator />
          <Item
            render={<Link params={{ document }} to="/legal/$document" />}
            size="sm"
          >
            <ItemMedia variant="icon">
              <Icon />
            </ItemMedia>
            <ItemContent>
              <ItemTitle>{LEGAL_TITLES[document]}</ItemTitle>
              <ItemDescription>
                {legal.published ? about : "还没有公布。"}
              </ItemDescription>
            </ItemContent>
            <ItemActions>
              <IconChevronRight className="size-4 text-muted-foreground" />
            </ItemActions>
          </Item>
        </Fragment>
      ))}
      {legal.published ? <ConsentRecordsRow /> : null}
      {legal.published ? (
        <>
          <Separator />
          <Item size="sm">
            <ItemMedia variant="icon">
              <IconBuilding />
            </ItemMedia>
            <ItemContent>
              <ItemTitle>运营主体</ItemTitle>
              <ItemDescription className="line-clamp-none">
                {[
                  legal.operator.name,
                  legal.operator.address,
                  legal.operator.contactEmail,
                  legal.operator.contactPhone,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </ItemDescription>
            </ItemContent>
          </Item>
        </>
      ) : null}
      {filings.map(({ number, title, href }) => (
        <Fragment key={href}>
          <Separator />
          <Item size="sm">
            <ItemMedia variant="icon">
              <IconCertificate />
            </ItemMedia>
            <ItemContent>
              <ItemTitle>{title}</ItemTitle>
            </ItemContent>
            <ItemActions>
              <a
                className="text-muted-foreground text-sm underline-offset-4 hover:underline"
                href={href}
                rel="noreferrer"
                target="_blank"
              >
                {number}
              </a>
            </ItemActions>
          </Item>
        </Fragment>
      ))}
    </>
  );
}

/** 注销自己的账号。账号由组织统一管理的部署没有这一行。 */
export function CloseAccountRow() {
  const status = useQuery(closureStatusQueryOptions());
  const [open, setOpen] = useState(false);
  if (!status.data?.available) return null;
  return (
    <>
      <Separator />
      <Item
        render={<button onClick={() => setOpen(true)} type="button" />}
        size="sm"
      >
        <ItemMedia variant="icon">
          <IconUserX />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>注销账号</ItemTitle>
          <ItemDescription>
            停用你的账号，所有设备退出登录，定时任务停下。
          </ItemDescription>
        </ItemContent>
        <ItemActions>
          <IconChevronRight className="size-4 text-muted-foreground" />
        </ItemActions>
      </Item>
      <CloseAccountDialog onOpenChange={setOpen} open={open} />
    </>
  );
}
