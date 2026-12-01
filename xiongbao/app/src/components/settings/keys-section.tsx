import { IconChevronRight, IconLock } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { PageRows } from "@/components/layout/page-shell";
import { SettingsSection } from "@/components/settings/settings-section";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { credentialListQueryOptions } from "@/lib/credentials/queries";

/**
 * 连接与技能的「密钥」一节（spec §5.3.4 `#keys`）：◆ 个人版是本人的「你的密钥」，★ 团队版是管理员的「团队的
 * 密钥」（带管理员节的固定首句）。都是一行「密钥」，进子页 `/settings/connections/keys`（N02、L01）。团队版成员
 * 没有这一节，也不去读密钥接口：行在节画出来以后才挂上，读取跟着它走。
 */
export function KeysSection() {
  return (
    <>
      <SettingsSection
        audience={{ who: "everyone", edition: "personal" }}
        id="keys"
        title="你的密钥"
      >
        <KeysRow />
      </SettingsSection>
      <SettingsSection
        audience={{ who: "team-admin", edition: "team" }}
        id="keys"
        title="团队的密钥"
      >
        <KeysRow />
      </SettingsSection>
    </>
  );
}

/**
 * 进密钥子页的一行，后半句数在用的密钥（已吊销的还列在子页里，但不算）。手里有数就画数：后台刷新失败时缓存里的
 * 列表还在，照样数；没有列表又读不到，才说读不到。
 */
function KeysRow() {
  const credentials = useQuery(credentialListQueryOptions());
  const live = credentials.data
    ? credentials.data.filter((credential) => credential.revokedAt === null)
        .length
    : null;
  return (
    <PageRows>
      <Item render={<Link to="/settings/connections/keys" />} size="sm">
        <ItemMedia variant="icon">
          <IconLock />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>密钥</ItemTitle>
          <ItemDescription>
            {live !== null
              ? `在用 ${live} 个`
              : credentials.isError
                ? "读不到密钥。"
                : "模型和应用用到的密钥保存在这里。"}
          </ItemDescription>
        </ItemContent>
        <ItemActions>
          <IconChevronRight className="size-4 text-muted-foreground" />
        </ItemActions>
      </Item>
    </PageRows>
  );
}
