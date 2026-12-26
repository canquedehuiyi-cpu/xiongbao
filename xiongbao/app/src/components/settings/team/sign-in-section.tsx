import { IconFingerprint, IconShieldLock } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import {
  directoryClaimsQueryOptions,
  isOpen,
} from "@/lib/directory-claims/queries";
import { setEnterpriseSettingMutationOptions } from "@/lib/enterprise/mutations";
import { enterpriseOverviewQueryOptions } from "@/lib/enterprise/queries";

/**
 * 团队管理 › 登录（spec §5.3.7 `#sign-in`，O02–O04）：强制 SSO（开关）、SCIM 自动开通（只读），描述写
 * `INITIAL_ADMIN_EMAILS` 的紧急入口。原来是企业管控页的「登录」一节，字一个没改。
 */
export function SignInSection() {
  return (
    <SettingsSection
      description="INITIAL_ADMIN_EMAILS 里的地址仍可用社交账号登录，作为紧急入口；每次这样的登录都会被审计。"
      id="sign-in"
      title="登录"
    >
      <SignInRows />
    </SettingsSection>
  );
}

function SignInRows() {
  const queryClient = useQueryClient();
  const overview = useQuery(enterpriseOverviewQueryOptions());
  const setSetting = useMutation(
    setEnterpriseSettingMutationOptions(queryClient),
  );
  const claims = useQuery({
    ...directoryClaimsQueryOptions(),
    enabled: overview.data?.scim.configured === true,
  });
  const unsettled = claims.data?.claims?.filter(isOpen).length ?? 0;
  if (overview.isPending) return null;
  if (overview.error || !overview.data?.settings) {
    return (
      <p className="mt-4 text-destructive text-sm" role="alert">
        读不到登录设置。请刷新页面。
      </p>
    );
  }
  const { settings, scim } = overview.data;

  return (
    <>
      {setSetting.error ? (
        <p className="mt-4 text-destructive text-sm" role="alert">
          {setSetting.error.message}
        </p>
      ) : null}
      <PageRows>
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconShieldLock />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>强制 SSO</ItemTitle>
            {/* 说明不截成两行：手机宽度下截掉的正是「OpenID Connect」这些关键词。 */}
            <ItemDescription className="line-clamp-none">
              {settings.ssoRequired
                ? "只有已登记的 SAML 或 OpenID Connect 身份提供方能让人登录。"
                : "成员也可以用 Google、Microsoft 或 Okta 登录。"}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Switch
              aria-label="强制 SSO"
              checked={settings.ssoRequired}
              data-setting-key="enterprise.ssoRequired"
              disabled={setSetting.isPending}
              onCheckedChange={(checked) =>
                setSetting.mutate({ key: "ssoRequired", value: checked })
              }
            />
          </ItemActions>
        </Item>
        <Separator />
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconFingerprint />
          </ItemMedia>
          <ItemContent className="min-w-32">
            <ItemTitle>SCIM 自动开通</ItemTitle>
            {/* 目录基础地址是一整串不断行的网址：允许在任意处换行，完整显示、能选中复制。 */}
            <ItemDescription className="line-clamp-none [overflow-wrap:anywhere]">
              {scim.configured
                ? `目录基础地址 ${scim.baseUrl ?? "（请设置 BETTER_AUTH_URL）"}，使用 SCIM_BEARER_TOKEN 作为 Bearer 令牌。注销开通会结束会话、把地址加入拒绝名单、停用连接器密钥并停掉他们的电脑。`
                : "已关闭。设置 SCIM_BEARER_TOKEN 后，可以接受来自 Okta、Entra 或其他目录的自动开通。"}
            </ItemDescription>
            {scim.configured && !scim.signInProvider ? (
              <ItemDescription className="line-clamp-none text-destructive">
                还没设置
                SCIM_SIGN_IN_PROVIDER，目录新建的人第一次登录会被拒。请写明他们用哪个公司登录：okta、microsoft，或登记公司登录时用的编号。
              </ItemDescription>
            ) : null}
            {unsettled > 0 ? (
              <ItemDescription className="line-clamp-none">
                有 {unsettled} 个人目录认不出来，
                <Link to="/settings/team/people">到成员页逐个核实</Link>。
              </ItemDescription>
            ) : null}
          </ItemContent>
          <ItemActions>
            {/* 只读状态写全「已开启 / 已关闭」，不写单字，免得看成一个开关的标签。 */}
            <span className="whitespace-nowrap text-muted-foreground text-sm">
              {scim.configured ? "已开启" : "已关闭"}
            </span>
          </ItemActions>
        </Item>
      </PageRows>
    </>
  );
}
