import { IconDeviceLaptop } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { productName } from "@/lib/brand";
import { type CardPlace, useCarryOn } from "@/lib/copilot/carry-on";
import { useConversation } from "@/lib/copilot/conversation";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { deviceAbilities } from "@/lib/devices/abilities";
import { devicesQueryOptions } from "@/lib/devices/queries";
import {
  askToConnectThisComputer,
  useThisComputer,
} from "@/lib/devices/this-computer";

/** 连上以后替他说的一句，员工就接着做刚才的事。 */
export const COMPUTER_READY_MESSAGE = "我的电脑连接好了，请继续刚才的任务。";
/** 「暂不」以后替他说的一句，员工换个办法接着做。 */
export const WITHOUT_COMPUTER_MESSAGE = "先不连接电脑，请用别的办法继续。";

/**
 * 任务要用到自己的电脑、而一台都没连接时画的卡片（`offer_connect_computer`）。
 *
 * 聊天从不要求先连电脑，真要用到时才在这里问一次：做什么用、到什么时候、在哪里撤销，各一句。连不连都由人定；
 * 一连上，对话自己接着往下做（`useCarryOn`，和应用卡片同一套），不用再说一遍。
 *
 * 在设备端的窗口里，按钮请设备端问他要不要连接眼前这台电脑，不用抄配对码。在普通浏览器里没有「这台电脑」可连，
 * 就去「电脑与设备」，那里有另一台电脑上要怎么做。
 */
export function ConnectComputerCard({ place }: { place?: CardPlace }) {
  const conversation = useConversation();
  const here = useThisComputer();
  const [later, setLater] = useState(false);
  const employeesRunOn = useQuery(deploymentCapabilitiesQueryOptions()).data
    ?.employeesRunOn;
  const devices = useQuery({
    ...devicesQueryOptions(),
    // 只有正等着它的那张卡勤快地问；翻回去看的旧卡片读一次就够。
    refetchInterval: (query) =>
      place?.latest && !query.state.data?.some((device) => device.online)
        ? 3_000
        : false,
  });
  const online = devices.data?.find((device) => device.online);
  const away = online ? undefined : devices.data?.[0];
  const { carried, offer } = useCarryOn({
    place,
    ready: devices.data ? online !== undefined : null,
    // 有电脑时员工手上没有这个工具，所以问的时候一定还没有连接。
    blockedWhenAsked: true,
    app: "你的电脑",
    message: COMPUTER_READY_MESSAGE,
  });
  const { can } = deviceAbilities({ roots: [], apps: [] }, employeesRunOn);

  return (
    <section
      aria-label="要用到你的电脑"
      className="flex flex-col gap-2.5 rounded-[14px] border border-border bg-card p-3.5 text-[13px] leading-relaxed"
      data-connect-computer=""
    >
      <p className="flex items-center gap-1.5 font-medium">
        <IconDeviceLaptop aria-hidden className="size-[15px]" />
        {online ? "你的电脑已经连接" : "这件事要用到你的电脑"}
      </p>
      {online ? (
        <p className="text-muted-foreground" role="status">
          {carried
            ? `「${online.name}」连接好了，员工接着做刚才的事。`
            : `「${online.name}」现在可以用了。`}
        </p>
      ) : away ? (
        <p className="text-muted-foreground">
          「{away.name}」不在线。打开它上面的「{productName()}{" "}
          设备端」就会自动连上，员工会接着做。
        </p>
      ) : (
        <div className="text-muted-foreground">
          <p>连接以后，员工可以：</p>
          <ul className="mt-0.5 list-disc pl-5">
            {can.map((line) => (
              <li key={line}>{line}</li>
            ))}
            <li>用你在那台电脑上添加过的文件夹和本机应用，没添加的用不了</li>
          </ul>
          <p className="mt-1">
            一直有效，随时可以在「电脑与设备」里移除这台电脑。
          </p>
        </div>
      )}
      {offer ? (
        <div>
          <Button onClick={offer} size="sm">
            继续刚才的事
          </Button>
        </div>
      ) : null}
      {devices.data && !online && !away ? (
        later ? (
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-muted-foreground" role="status">
              先不连接，什么都没有打开。
            </p>
            <Button onClick={() => setLater(false)} size="sm" variant="ghost">
              重新选择
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {here ? (
              <Button onClick={askToConnectThisComputer} size="sm">
                连接这台电脑
              </Button>
            ) : (
              <Link
                className={buttonVariants({ size: "sm" })}
                hash="my-devices"
                {...(conversation ? { onClick: conversation.leave } : {})}
                to="/settings/devices"
              >
                去连接电脑
              </Link>
            )}
            <Button
              onClick={() => {
                setLater(true);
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
      {devices.error ? (
        <p className="text-destructive" role="alert">
          {devices.error.message}
        </p>
      ) : null}
    </section>
  );
}
