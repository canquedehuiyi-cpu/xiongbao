import { IconKey, IconPlus } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { StatusBadge } from "@/components/admin/admin-kit";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
} from "@/components/layout/page-shell";
import { StaggerItem } from "@/components/layout/stagger";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { revokeCredentialMutationOptions } from "@/lib/credentials/mutations";
import {
  type CredentialStatus,
  credentialListQueryOptions,
} from "@/lib/credentials/queries";
import { useManagePaths } from "@/lib/manage-paths";

/** 返回连接与技能的密钥一节。 */
const BACK = {
  label: "连接与技能",
  linkProps: { to: "/settings/connections", hash: "keys" },
} as const;

/**
 * 类型的中文名，同添加密钥页的「类型」两项。服务器还存着别的几种（MCP 服务器的令牌、外部员工的钥匙……），
 * 那几种在这里没有约定的中文名，照它的代号写出来，不冒充成「连接器」。
 */
const KIND_LABEL: Partial<Record<string, string>> = {
  model: "模型",
  connector: "连接器",
};

function kindLabel(kind: CredentialStatus["kind"]): React.ReactNode {
  const label = KIND_LABEL[kind];
  return label ?? <span className="font-mono text-[12px]">{kind}</span>;
}

/**
 * 设置 › 连接与技能 › 密钥（spec §5.3.4 `#keys`）：两个版本同一页，同名「密钥」（§5.8）。团队版只有管理员进得来。
 *
 * X11：本产品的管理 › 凭据（对话框版，已删）与这一页读同一份数据，它独有的几样补在这里——类型说中文；状态用字
 * 写在徽标里（在用 / 已吊销），不只靠颜色；已吊销的那行没有东西可吊销，就不放按钮。添加仍是自己的一页
 * （布局技能 Procedure 5），替换在用密钥的提醒在那一页上。
 */
export function CredentialsPage() {
  const paths = useManagePaths();
  const personal = paths.edition === "personal";
  const queryClient = useQueryClient();
  const credentials = useQuery(credentialListQueryOptions());
  const revokeCredential = useMutation(
    revokeCredentialMutationOptions(queryClient),
  );

  return (
    <PageShell
      action={
        // Its own screen, `keys/new.tsx`, which says why the form is not on this page.
        <Button
          render={(props) => <Link {...props} {...paths.newCredential()} />}
          size="sm"
          variant="ghost"
        >
          <IconPlus />
          添加密钥
        </Button>
      }
      backButton={BACK}
      description={
        personal
          ? "你的应用和模型用到的 API 密钥保存在这里。保存后不能再查看密钥的值。"
          : "团队的应用和模型用到的 API 密钥保存在这里。保存后不能再查看密钥的值。"
      }
      title={paths.credentialsLabel}
    >
      <PageSection title="已保存的密钥">
        {credentials.isPending ? null : credentials.error ? (
          <p className="mt-4 text-destructive text-sm" role="alert">
            读不到密钥。请刷新页面。
          </p>
        ) : credentials.data.length === 0 ? (
          <PageEmpty
            action={
              <Button
                render={(props) => (
                  <Link {...props} {...paths.newCredential()} />
                )}
                size="sm"
                variant="outline"
              >
                <IconPlus />
                添加密钥
              </Button>
            }
            icon={IconKey}
            title="还没有密钥"
          >
            模型和应用用到的密钥会出现在这里。
          </PageEmpty>
        ) : (
          <PageRows>
            {credentials.data.map((credential, index) => (
              <StaggerItem index={index} key={credential.id}>
                <Item size="sm">
                  <ItemContent>
                    <ItemTitle>{credential.provider}</ItemTitle>
                    <ItemDescription>
                      {kindLabel(credential.kind)} ·{" "}
                      <span className="font-mono text-[12px]">
                        {credential.keyId}
                      </span>
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    {/* The state in words, so a revoked key reads as revoked without colour. */}
                    <StatusBadge
                      tone={credential.revokedAt ? "muted" : "positive"}
                    >
                      {credential.revokedAt ? "已吊销" : "在用"}
                    </StatusBadge>
                    {/* A revoked key has nothing left to revoke; its badge says so. */}
                    {credential.revokedAt ? null : (
                      <Button
                        disabled={revokeCredential.isPending}
                        onClick={() => revokeCredential.mutate(credential.id)}
                        size="sm"
                        variant="outline"
                      >
                        吊销
                      </Button>
                    )}
                  </ItemActions>
                </Item>
                {index !== credentials.data.length - 1 && <Separator />}
              </StaggerItem>
            ))}
          </PageRows>
        )}
      </PageSection>
    </PageShell>
  );
}
