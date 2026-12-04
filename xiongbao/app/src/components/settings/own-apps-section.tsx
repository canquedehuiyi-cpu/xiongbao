import {
  IconApps,
  IconChevronRight,
  IconLink,
  IconPlug,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import * as React from "react";
import { PageEmpty, PageRows } from "@/components/layout/page-shell";
import { RowMark } from "@/components/layout/row-mark";
import { SettingsSection } from "@/components/settings/settings-section";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { useManagePaths } from "@/lib/manage-paths";
import { replaceServerTokenMutationOptions } from "@/lib/plugins/mutations";
import {
  type AddTarget,
  addOwnCustomServerMutationOptions,
  addOwnServerMutationOptions,
  ownServers,
  presetServers,
  removeOwnServerMutationOptions,
} from "@/lib/plugins/own-apps";
import { moreAppsRow } from "@/lib/plugins/provider-vocabulary";
import {
  appKeyOf,
  type PluginServer,
  pluginsPageQueryOptions,
  pluginsProvider,
} from "@/lib/plugins/queries";
import { useSettingsAudience } from "@/lib/settings/audience";
import { useZh } from "@/lib/translations/queries";

/** 团队版的每个人：个人版只有一个人，他的应用都在连接列表上。 */
const TEAM_EVERYONE = { who: "everyone", edition: "team" } as const;

/**
 * 设置 › 连接与技能 › 应用里人人都有的两节（规格 §5.6）。
 *
 * 「我的应用」是看的人自己添加的：只有他看得到，令牌、登录方式、刷新、删除都是他自己的事，装也只装给他自己的
 * 员工。「站点预置」是管理员为大家加的，普通用户在这里只能打开它的页面连自己的账号、装给员工。管理员的预置
 * 管理在 `TeamAppsSection`，同一批预置不在这里再列一遍。
 */
export function OwnAppsSection() {
  const audience = useSettingsAudience();
  const [adding, setAdding] = React.useState(false);
  const addButton = (
    <Button onClick={() => setAdding(true)} size="sm" type="button">
      添加应用
    </Button>
  );
  return (
    <>
      <SettingsSection
        action={addButton}
        audience={TEAM_EVERYONE}
        description="你添加的应用只有你看得到，可以装给你自己的员工。"
        id="own-apps"
        title="我的应用"
      >
        <OwnAppRows addButton={addButton} />
        <AddOwnAppDialog onOpenChange={setAdding} open={adding} />
      </SettingsSection>
      {audience.isAdmin ? null : (
        <SettingsSection
          audience={TEAM_EVERYONE}
          description="管理员为大家添加的应用。打开一个连接你自己的账号，再装给你的员工。"
          id="site-presets"
          title="站点预置"
        >
          <PresetRows />
        </SettingsSection>
      )}
    </>
  );
}

/** 一行右边的摘要：当前的答案，不写字段名。 */
function summaryFor(server: PluginServer): string {
  if (server.tools.length === 0) return "还没有工具";
  const bots = new Set(server.tools.flatMap((tool) => tool.grantedTo)).size;
  const tools = `${server.tools.length} 个工具`;
  return bots === 0 ? `${tools} · 没有员工` : `${tools} · ${bots} 位员工`;
}

function OwnAppRows({ addButton }: { addButton: React.ReactNode }) {
  const zh = useZh();
  const paths = useManagePaths();
  const queryClient = useQueryClient();
  const plugins = useQuery(pluginsPageQueryOptions());
  const remove = useMutation(removeOwnServerMutationOptions(queryClient));
  const [removing, setRemoving] = React.useState<PluginServer | null>(null);

  if (plugins.isPending) return null;
  if (plugins.error) {
    return (
      <p className="mt-4 text-destructive text-sm" role="alert">
        读不到你的应用。请刷新页面。
      </p>
    );
  }
  const servers = ownServers(plugins.data);

  return (
    <>
      {remove.error ? (
        <p className="mt-4 text-destructive text-sm" role="alert">
          {remove.error.message}
        </p>
      ) : null}
      {servers.length === 0 ? (
        <PageEmpty action={addButton} icon={IconPlug} title="还没有添加应用">
          添加以后，你可以设置它，再装给你的员工。
        </PageEmpty>
      ) : (
        <PageRows>
          {servers.map((server, index) => {
            const title = zh(server.title);
            return (
              <React.Fragment key={server.id}>
                <Item data-testid={`own-app-${server.id}`} size="sm">
                  <RowMark>
                    <IconPlug className="size-4" />
                  </RowMark>
                  <ItemContent>
                    <ItemTitle>{title}</ItemTitle>
                    <ItemDescription
                      className={
                        server.lastError ? "text-destructive" : undefined
                      }
                    >
                      {server.lastError ?? (zh(server.summary) || server.url)}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <span className="text-muted-foreground text-xs">
                      {summaryFor(server)}
                    </span>
                    <Link
                      {...paths.plugin(server.id)}
                      aria-label={`设置 ${title}`}
                      className={buttonVariants({
                        size: "sm",
                        variant: "outline",
                      })}
                    >
                      设置
                    </Link>
                    <Button
                      aria-label={`删除 ${title}`}
                      onClick={() => {
                        remove.reset();
                        setRemoving(server);
                      }}
                      size="sm"
                      type="button"
                      variant="ghost"
                    >
                      删除
                    </Button>
                  </ItemActions>
                </Item>
                {index !== servers.length - 1 && <Separator />}
              </React.Fragment>
            );
          })}
        </PageRows>
      )}
      <Dialog
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        open={removing !== null}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              删除 {removing ? zh(removing.title) : ""}？
            </DialogTitle>
            <DialogDescription>
              你的员工会用不了它的工具。它用的你的账号连接，如果你别的应用没在用，也一起断开。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-4">
            <Button
              onClick={() => setRemoving(null)}
              size="sm"
              type="button"
              variant="outline"
            >
              取消
            </Button>
            <Button
              disabled={remove.isPending}
              onClick={() => {
                if (removing) remove.mutate(removing.id);
                setRemoving(null);
              }}
              size="sm"
              type="button"
              variant="destructive"
            >
              删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** 普通用户看到的站点预置：打开它的页面连账号、装给员工。按行 id 链接，不按目录键猜。 */
function PresetRows() {
  const zh = useZh();
  const paths = useManagePaths();
  const plugins = useQuery(pluginsPageQueryOptions());
  if (plugins.isPending) return null;
  if (plugins.error) {
    return (
      <p className="mt-4 text-destructive text-sm" role="alert">
        读不到站点预置。请刷新页面。
      </p>
    );
  }
  const servers = presetServers(plugins.data);
  if (servers.length === 0) {
    return (
      <PageEmpty icon={IconApps} title="还没有站点预置">
        管理员添加以后，它们会出现在这里。
      </PageEmpty>
    );
  }
  return (
    <PageRows>
      {servers.map((server, index) => (
        <React.Fragment key={server.id}>
          {/* 链接本身不带子元素：`useRender` 合并属性，传进来的子元素会替换掉行自己的内容。 */}
          <Item
            data-testid={`preset-${server.id}`}
            render={<Link {...paths.plugin(server.id)} />}
            size="sm"
          >
            <RowMark>
              <IconApps className="size-4" />
            </RowMark>
            <ItemContent>
              <ItemTitle>{zh(server.title)}</ItemTitle>
              <ItemDescription>{zh(server.summary)}</ItemDescription>
            </ItemContent>
            <ItemActions>
              <span className="text-muted-foreground text-xs">
                {server.canConnect === false
                  ? "只给管理员的员工用"
                  : summaryFor(server)}
              </span>
              <IconChevronRight className="size-4 shrink-0 text-muted-foreground" />
            </ItemActions>
          </Item>
          {index !== servers.length - 1 && <Separator />}
        </React.Fragment>
      ))}
    </PageRows>
  );
}

/**
 * 加到「我的应用」：从目录选一个、到平台的应用目录里找，或者按地址加。目录里站点已经预置的条目不再列：那些
 * 直接在站点预置里装就行，加自己的一份服务器也会拒绝（409，原话照登）。
 */
function AddOwnAppDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const zh = useZh();
  const paths = useManagePaths();
  const queryClient = useQueryClient();
  const plugins = useQuery(pluginsPageQueryOptions());
  const add = useMutation(addOwnServerMutationOptions(queryClient));
  const [byAddress, setByAddress] = React.useState(false);

  const close = (next: boolean) => {
    if (!next) {
      setByAddress(false);
      add.reset();
    }
    onOpenChange(next);
  };

  const servers = plugins.data?.servers ?? [];
  const taken = new Set(servers.map(appKeyOf));
  const catalogue = (plugins.data?.catalogue ?? []).filter(
    (entry) => !taken.has(entry.key),
  );
  const provider = pluginsProvider(plugins.data);
  const platform = moreAppsRow(
    provider,
    plugins.data?.composioConfigured ?? false,
  );

  return (
    <Dialog onOpenChange={close} open={open}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{byAddress ? "按地址添加" : "添加应用"}</DialogTitle>
          <DialogDescription>
            加到「我的应用」里，只有你看得到。添加以后再设置它、装给你的员工。
          </DialogDescription>
        </DialogHeader>
        {byAddress ? (
          <CustomAppForm
            onCancel={() => setByAddress(false)}
            onDone={() => close(false)}
            target="own"
          />
        ) : (
          <DialogBody className="mt-4 overflow-y-auto">
            {add.error ? (
              <p className="mb-3 text-destructive text-sm" role="alert">
                {add.error.message}
              </p>
            ) : null}
            <PageRows className="mt-0">
              {catalogue.map((entry) => {
                const title = zh(entry.title);
                return (
                  <React.Fragment key={entry.key}>
                    <Item size="sm" variant="muted">
                      <ItemContent>
                        <ItemTitle>{title}</ItemTitle>
                        <ItemDescription>{zh(entry.summary)}</ItemDescription>
                      </ItemContent>
                      <ItemActions>
                        <Button
                          aria-label={`添加 ${title}`}
                          disabled={add.isPending}
                          onClick={() =>
                            add.mutate(
                              { key: entry.key, target: "own" },
                              { onSuccess: () => close(false) },
                            )
                          }
                          size="sm"
                          type="button"
                          variant="outline"
                        >
                          添加
                        </Button>
                      </ItemActions>
                    </Item>
                    <Separator />
                  </React.Fragment>
                );
              })}
              {platform.linked ? (
                <>
                  <Item
                    render={<Link {...paths.brokerDirectory(provider)} />}
                    size="sm"
                    variant="muted"
                  >
                    <ItemContent>
                      <ItemTitle>通过平台添加</ItemTitle>
                      <ItemDescription>
                        从更多可以连接的应用里找一个，加到你的应用里。
                      </ItemDescription>
                    </ItemContent>
                    <ItemActions>
                      <IconChevronRight className="size-4 shrink-0 text-muted-foreground" />
                    </ItemActions>
                  </Item>
                  <Separator />
                </>
              ) : null}
              <Item
                render={
                  <button onClick={() => setByAddress(true)} type="button" />
                }
                size="sm"
                variant="muted"
              >
                <ItemContent>
                  <ItemTitle>按地址添加</ItemTitle>
                  <ItemDescription>
                    填一个 MCP 服务器的地址。内网和本机的地址加不上。
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <IconLink className="size-4 shrink-0 text-muted-foreground" />
                </ItemActions>
              </Item>
            </PageRows>
          </DialogBody>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * 按地址加一个应用。加给自己时名字只是显示用的，行的编号由服务器起；加成站点预置（只有管理员）时还要一个
 * 英文名字，员工的工具名以它开头。令牌在加好以后写到新的那一行上。
 */
export function CustomAppForm({
  target,
  onCancel,
  onDone,
}: {
  target: AddTarget;
  onCancel: () => void;
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const add = useMutation(addOwnCustomServerMutationOptions(queryClient));
  const token = useMutation(replaceServerTokenMutationOptions(queryClient));
  const [title, setTitle] = React.useState("");
  const [url, setUrl] = React.useState("");
  const [name, setName] = React.useState("");
  const [secret, setSecret] = React.useState("");
  const error = add.error ?? token.error;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    try {
      const server = await add.mutateAsync({
        // 加给自己时服务器只检查这个名字，行的编号它自己起。
        id: target === "preset" ? name.trim() : "custom",
        title: title.trim(),
        url: url.trim(),
        target,
      });
      if (secret.trim()) {
        await token.mutateAsync({ serverId: server.id, token: secret });
      }
      onDone();
    } catch {
      // 原话在下面的提示里。
    }
  };

  const busy = add.isPending || token.isPending;
  return (
    <form className="contents" onSubmit={(event) => void submit(event)}>
      <DialogBody className="mt-4 overflow-y-auto">
        {error ? (
          <p className="mb-3 text-destructive text-sm" role="alert">
            {error.message}
          </p>
        ) : null}
        <div className="flex flex-col gap-3">
          <Field>
            <FieldLabel htmlFor="custom-app-title">名称</FieldLabel>
            <Input
              id="custom-app-title"
              onChange={(event) => setTitle(event.target.value)}
              required
              value={title}
            />
          </Field>
          {target === "preset" ? (
            <Field>
              <FieldLabel htmlFor="custom-app-name">英文名字</FieldLabel>
              <Input
                id="custom-app-name"
                onChange={(event) => setName(event.target.value)}
                required
                value={name}
              />
              <FieldDescription>
                小写字母、数字和连字符。员工的工具名以它开头，加好以后改不了。
              </FieldDescription>
            </Field>
          ) : null}
          <Field>
            <FieldLabel htmlFor="custom-app-url">地址</FieldLabel>
            <Input
              id="custom-app-url"
              onChange={(event) => setUrl(event.target.value)}
              required
              type="url"
              value={url}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="custom-app-token">访问令牌（可选）</FieldLabel>
            <Input
              id="custom-app-token"
              onChange={(event) => setSecret(event.target.value)}
              type="password"
              value={secret}
            />
            <FieldDescription>
              服务器要的话才填。保存以后不会再显示。
            </FieldDescription>
          </Field>
        </div>
      </DialogBody>
      <DialogFooter className="mt-4">
        <Button onClick={onCancel} size="sm" type="button" variant="outline">
          返回
        </Button>
        <Button disabled={busy} size="sm" type="submit">
          添加
        </Button>
      </DialogFooter>
    </form>
  );
}
