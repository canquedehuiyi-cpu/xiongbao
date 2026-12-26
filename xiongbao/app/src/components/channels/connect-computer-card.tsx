import { IconDeviceLaptop } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button, buttonVariants } from "@/components/ui/button";
import { productName } from "@/lib/brand";
import { type CardPlace, useCarryOn } from "@/lib/copilot/carry-on";
import { useConversation } from "@/lib/copilot/conversation";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { deviceAbilities } from "@/lib/devices/abilities";
import { useConnectChoice } from "@/lib/devices/connect-choice";
import { removeDeviceMutationOptions } from "@/lib/devices/mutations";
import {
  devicesQueryOptions,
  type RegisteredDevice,
} from "@/lib/devices/queries";
import { useFullSeats } from "@/lib/devices/seats";
import {
  askToConnectThisComputer,
  pairedHere,
  useThisComputer,
} from "@/lib/devices/this-computer";

/** 连上以后替他说的一句，员工就接着做刚才的事。 */
export const COMPUTER_READY_MESSAGE = "电脑连接好了，请继续刚才的任务。";
/** 「暂不」以后替他说的一句，员工换个办法接着做。 */
export const WITHOUT_COMPUTER_MESSAGE = "先不连接电脑，请用别的办法继续。";

const named = (devices: readonly RegisteredDevice[]) =>
  devices.map((device) => `「${device.name}」`).join("");

/**
 * 任务要用到自己的电脑、而一台都没连着时画的卡片（`offer_connect_computer`）。
 *
 * 聊天从不要求先连电脑，真要用到时才在这里问一次：做什么用、到什么时候、在哪里撤销，各一句。连不连都由人定；
 * 一连上，对话自己接着往下做（`useCarryOn`，和应用卡片同一套），不用再说一遍。
 *
 * 以前连过、现在都不在线的，一样能连别的：旧的那台可能已经不用了，只叫人回去开它，换了电脑的人就卡在这里。
 * 套餐的台数连满了，旧的那台不在线也占着位置，就先在这里请他移除一台，写明移除以后会怎样；移除哪台由他点。
 *
 * 在设备端的窗口里，按钮请设备端问他要不要连接眼前这台电脑，不用抄配对码。在普通浏览器里没有「这台电脑」可连，
 * 就去「电脑与设备」，那里有另一台电脑上要怎么做。
 *
 * 接着做，得是他要的那台连上了（`lib/devices/connect-choice.ts`）。什么都没点、旧电脑自己上线，算：卡片上就是
 * 这么说的。点了连接别的、或者「暂不」以后旧电脑上线，不算：只说它连上了，用不用它由人按。
 */
export function ConnectComputerCard({ place }: { place?: CardPlace }) {
  const conversation = useConversation();
  const here = useThisComputer();
  const { choice, choose, justNow } = useConnectChoice(place?.toolCallId);
  const employeesRunOn = useQuery(deploymentCapabilitiesQueryOptions()).data
    ?.employeesRunOn;

  /** 连着的、而且就是他要的那台。 */
  const wanted = (list: readonly RegisteredDevice[]) => {
    const online = list.filter((device) => device.online);
    if (!choice) return online[0];
    if (choice.kind === "here")
      return online.find((device) => device === pairedHere(here, list));
    if (choice.kind === "another")
      return online.find(
        (device) =>
          !(device.id in choice.before) ||
          choice.before[device.id] !== device.pairedAt,
      );
    return undefined;
  };
  const devices = useQuery({
    ...devicesQueryOptions(),
    // 只有正等着它的那张卡勤快地问；翻回去看的旧卡片、说了「暂不」的，读一次就够。
    refetchInterval: (query) =>
      place?.latest &&
      choice?.kind !== "later" &&
      !wanted(query.state.data ?? [])
        ? 3_000
        : false,
  });
  const list = devices.data ?? [];
  const ready = wanted(list);
  /** 连着，但不是他要的那台。 */
  const others = ready ? [] : list.filter((device) => device.online);
  const later = choice?.kind === "later";
  const { carried, offer } = useCarryOn({
    place,
    ready: devices.data ? Boolean(ready) || others.length > 0 : null,
    // 有电脑连着时员工手上没有这个工具，所以问的时候一定都没连着。
    blockedWhenAsked: true,
    waited: Boolean(ready) && choice !== null && justNow,
    hold: !ready,
    app: "你的电脑",
    message: COMPUTER_READY_MESSAGE,
  });
  const done = ready ?? (later || carried ? others[0] : undefined);
  const own = pairedHere(here, list);
  /** 连满了，再连一台之前要先移除一台。 */
  const full = useFullSeats(own ? 0 : list.length);
  const remove = useMutation(removeDeviceMutationOptions(useQueryClient()));
  const { can } = deviceAbilities({ roots: [], apps: [] }, employeesRunOn);

  return (
    <section
      aria-label="要用到你的电脑"
      className="flex flex-col gap-2.5 rounded-[14px] border border-border bg-card p-3.5 text-[13px] leading-relaxed"
      data-connect-computer=""
    >
      <p className="flex items-center gap-1.5 font-medium">
        <IconDeviceLaptop aria-hidden className="size-[15px]" />
        {done ? "你的电脑已经连接" : "这件事要用到你的电脑"}
      </p>
      {done ? (
        <p className="text-muted-foreground" role="status">
          {carried
            ? `「${done.name}」连接好了，员工接着做刚才的事。`
            : `「${done.name}」现在可以用了。`}
        </p>
      ) : devices.data ? (
        <div className="flex flex-col gap-2 text-muted-foreground">
          {others.length > 0 ? (
            <p role="status">
              {named(others)}
              现在连上了。
              {choice?.kind === "open"
                ? "你点过「暂不」"
                : "它不是你要连接的那台"}
              ，所以员工没有接着做。
              {offer ? "要用它，请点「用它继续」。" : ""}
            </p>
          ) : own ? (
            <p>
              「{own.name}」就是这台电脑，现在没有连上服务器，会自己重连
              {!choice || choice.kind === "here" ? "，连上后员工接着做" : ""}。
            </p>
          ) : list.length > 0 ? (
            <p>
              {named(list)}
              {list.length > 1 ? "都" : ""}不在线。还在用的话，打开它上面的「
              {productName()} 设备端」就会自动连上
              {choice ? "" : "，员工会接着做"}。
              {full
                ? null
                : here
                  ? "换了电脑，就连接这台。"
                  : "换了电脑，就去连接现在用的这台。"}
            </p>
          ) : null}
          {full ? (
            <p>
              你的套餐最多连接 {full}{" "}
              台电脑，不在线的也算。换了电脑，就先移除不再用的，再连接
              {here ? "这台" : "现在用的这台"}
              。移除后，那台电脑要重新连接才能再用。
            </p>
          ) : null}
          {own ? null : (
            <div>
              <p>连接以后，员工可以：</p>
              <ul className="mt-0.5 list-disc pl-5">
                {can.map((line) => (
                  <li key={line}>{line}</li>
                ))}
                <li>
                  用你在那台电脑上添加过的文件夹和本机应用，没添加的用不了
                </li>
              </ul>
              <p className="mt-1">
                一直有效，随时可以在「电脑与设备」里移除这台电脑。
              </p>
            </div>
          )}
        </div>
      ) : null}
      {offer && !later ? (
        <div>
          <Button
            onClick={offer}
            size="sm"
            variant={ready ? "default" : "outline"}
          >
            {ready ? "继续刚才的事" : "用它继续"}
          </Button>
        </div>
      ) : null}
      {devices.data && !done ? (
        later ? (
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-muted-foreground" role="status">
              先不连接，什么都没有打开。
            </p>
            <Button
              onClick={() => choose({ kind: "open" })}
              size="sm"
              variant="ghost"
            >
              重新选择
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {own ? null : full ? (
              list.map((device) => (
                <Button
                  disabled={remove.isPending}
                  key={device.id}
                  onClick={() => remove.mutate(device.id)}
                  size="sm"
                  variant="outline"
                >
                  移除「{device.name}」
                </Button>
              ))
            ) : here ? (
              <Button
                onClick={() => {
                  choose({ kind: "here" });
                  askToConnectThisComputer();
                }}
                size="sm"
              >
                连接这台电脑
              </Button>
            ) : (
              <Link
                className={buttonVariants({ size: "sm" })}
                hash="my-devices"
                onClick={() => {
                  choose({
                    kind: "another",
                    before: Object.fromEntries(
                      list.map((device) => [device.id, device.pairedAt]),
                    ),
                  });
                  conversation?.leave();
                }}
                to="/settings/devices"
              >
                {list.length > 0 ? "去连接另一台" : "去连接电脑"}
              </Link>
            )}
            <Button
              onClick={() => {
                choose({ kind: "later" });
                // 这张卡还是对话里最新的一件事时，替他说一句，员工就换个办法接着做。
                if (place?.latest) conversation?.ask(WITHOUT_COMPUTER_MESSAGE);
              }}
              size="sm"
              variant="ghost"
            >
              暂不
            </Button>
          </div>
        )
      ) : null}
      {devices.error || remove.error ? (
        <p className="text-destructive" role="alert">
          {(devices.error ?? remove.error)?.message}
        </p>
      ) : null}
    </section>
  );
}
