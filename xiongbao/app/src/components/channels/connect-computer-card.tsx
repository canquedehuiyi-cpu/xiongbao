import { IconDeviceLaptop } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { WITHOUT_COMPUTER_MESSAGE } from "@xiongbao/shared/connect-computer";
import { useRef, useState } from "react";
import { RemoveDevice } from "@/components/devices/remove-device";
import { Button, buttonVariants } from "@/components/ui/button";
import { productName } from "@/lib/brand";
import {
  type CardPlace,
  pressOn,
  UNSURE_CARRIED_ON,
  useCarryOn,
} from "@/lib/copilot/carry-on";
import { useConversation } from "@/lib/copilot/conversation";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { deviceAbilities } from "@/lib/devices/abilities";
import { useConnectChoice } from "@/lib/devices/connect-choice";
import { deviceCalled, deviceFacts, noneChosen } from "@/lib/devices/facts";
import { chooseDevice, saidOnCards } from "@/lib/devices/mutations";
import {
  conversationComputerQueryOptions,
  deviceKeys,
  devicesQueryOptions,
  type RegisteredDevice,
} from "@/lib/devices/queries";
import { useFullSeats } from "@/lib/devices/seats";
import { pairedHere, useThisComputer } from "@/lib/devices/this-computer";
import { rememberForSession } from "@/lib/session-memory";

/** 连上以后替他说的一句，员工就接着做刚才的事。 */
export const COMPUTER_READY_MESSAGE = "电脑连接好了，请继续刚才的任务。";
export { WITHOUT_COMPUTER_MESSAGE };

/** 服务器说这张卡已经接着做过了，而这一页没有做过：在别的窗口里，或者这一页上一次没等到回话。 */
const GONE_ON =
  "这件事多半已经接着做了：可能是刚才那一次，也可能在你的另一个窗口里。员工没有动静的话，可以再说一次。";

const named = (
  devices: readonly RegisteredDevice[],
  list: readonly RegisteredDevice[] = devices,
) => devices.map((device) => deviceCalled(device, list)).join("");

/**
 * 设备模式里有几台电脑：每件活各用各的，服务器不说 `inUse`。这段对话用的是哪一台另外问
 * （`conversationComputerQueryOptions`），问不到时，连着的哪一台都不当成是它，写出名字由他点。
 */
const perEmployee = (list: readonly RegisteredDevice[]) =>
  list.length > 1 && list.every((device) => device.inUse === undefined);

/** 接着做用的不是它们在等的那台，这几步就作废：点之前先写明。 */
function voids(
  waiting: readonly { device: RegisteredDevice; steps: number }[],
  list: readonly RegisteredDevice[],
): string {
  const [only, ...more] = waiting;
  if (!only) return "";
  const each = waiting.map(
    ({ device, steps }) => `${steps} 步在等${deviceCalled(device, list)}`,
  );
  return more.length === 0
    ? `这段对话里有 ${each[0]}。用别的电脑接着做，这几步就作废，不会再做。`
    : `这段对话里有 ${each.join("、")}。用哪一台接着做，等其他电脑的就作废，不会再做。`;
}

/** 这一页已经告诉过服务器要接着做的卡片：话没说成再按一次，不当成是别的窗口说的。 */
const toldHere = new Set<string>();
rememberForSession(() => toldHere.clear());

/**
 * 任务要用到自己的电脑、而一台都没连着时画的卡片（`offer_connect_computer`）。
 *
 * 聊天从不要求先连电脑，真要用到时才在这里问一次：做什么用、到什么时候、在哪里撤销，各一句。连不连都由人定；
 * 他在这里点了连接，一连上，对话自己接着往下做（`useCarryOn`，和应用卡片同一套），不用再说一遍。
 *
 * 以前连过、现在都不在线的，一样能连别的：旧的那台可能已经不用了，只叫人回去开它，换了电脑的人就卡在这里。
 * 套餐的台数连满了，旧的那台不在线也占着位置，就先在这里请他移除一台：每台连没连着、哪天配对的都列出来，点了
 * 「移除」再问一次，写明移除以后会怎样（`RemoveDevice`）。
 *
 * 在设备端的窗口里，按钮请设备端问他要不要连接眼前这台电脑，不用抄配对码；这台已经连着，就没有再连一次的按钮。
 * 在普通浏览器里没有「这台电脑」可连，就去「电脑与设备」，那里有另一台电脑上要怎么做。
 *
 * 连着的不是员工用的那台，而这张卡片又不能替他换（对话往前走了、或者是群里的），就照实说，并指给他去哪里换。
 *
 * 他在设备端的窗口里点「暂不」，和在这里点是一样的：这张卡不再等，员工换个办法接着做，也可以重新选。替他说的那一句
 * 只有还是最新一件事的卡片、在他自己的对话里、当场画着的时候才说，一次。没说成的（他去看别的对话了），回来时由他按
 * 「不用电脑，请继续」。
 *
 * 自己接着做只认一种：他刚在这张卡上点了连接（`lib/devices/connect-choice.ts`），他要的那台连上了，而那一轮这一页
 * 看着正常说完，除了画这一张卡什么都没做，也没有什么在等他答复。旧电脑自己上线，谁都没点，就只说它连上了，给他
 * 「继续刚才的事」：它上线说明不了他还要不要做，他也许早把员工暂停了、把活取消或者换人了。翻回来看到的旧卡片（刷新过、
 * 重新登录过、账号停用又恢复），他在这段对话里别的卡片上说过「暂不」，按钮已经给过他没有按，也都一样。点了连接别的、
 * 或者「暂不」以后旧电脑上线，用不用它由人按。
 *
 * 接着做以前先告诉服务器用哪一台（`chooseDevice`），答应了才替他说。员工用哪一台是记着的，服务器从不自己换：只连上
 * 不说，事情还是会去找原来那台。告诉不成就不说，写明没成，由他再按一次。几台里还没选过的，也在这里请他点一台。
 *
 * 设备模式里每段对话有自己用的那台：改用另一台只换这段对话，别的对话照旧。还有几步在等原来那台的，换了就不做了，
 * 所以点之前写明有几步。
 *
 * 他点连接到电脑连上，可能过了好一会儿，设备端和浏览器也可能同时开着这段对话，各看各的，所以自己接着做以前由服务器
 * 最后把关：还是这一页看着说完的那一轮，员工没有暂停，活没有取消、没有换人，他没有在别处说「暂不」、没有在别处另点连接、没有另选
 * 一台，这张卡也没有在别处接着做过。已经在别处接着做的，写明白，再按一次才再说一遍。
 */
export function ConnectComputerCard({ place }: { place?: CardPlace }) {
  const queryClient = useQueryClient();
  const conversation = useConversation();
  const here = useThisComputer();
  const [told, setTold] = useState(false);
  const toldRef = useRef(false);
  const [used, setUsed] = useState<string | null>(null);
  /** 服务器说这张卡已经接着做过了，多半是在他的另一个窗口里。 */
  const [gone, setGone] = useState(false);
  /** 替他说一句，员工就换个办法接着做。只说一次；对话往前走了、或者是群里的卡片，都不说。 */
  const goWithout = () => {
    if (!place?.latest || toldRef.current || !conversation) return;
    toldRef.current = true;
    setTold(true);
    conversation.ask(WITHOUT_COMPUTER_MESSAGE, (how) => {
      if (how === "unsent") {
        toldRef.current = false;
        setTold(false);
      }
    });
  };
  const { askHere, changed, choice, choose, declinedBefore, goesOn, justNow } =
    useConnectChoice(place?.toolCallId, conversation?.id, goWithout);
  const employeesRunOn = useQuery(deploymentCapabilitiesQueryOptions()).data
    ?.employeesRunOn;

  const eachItsOwn = perEmployee(
    queryClient.getQueryData(devicesQueryOptions().queryKey) ?? [],
  );
  const { data: ours, isLoading: asking } = useQuery({
    ...conversationComputerQueryOptions(conversation?.id ?? ""),
    enabled: eachItsOwn && Boolean(place?.latest && conversation),
  });

  /** 连着的、而且就是他要的那台。 */
  const wanted = (list: readonly RegisteredDevice[]) => {
    const online = list.filter((device) => device.online);
    // 没有点过就跟着服务器：员工用的那台。它不在、或者几台里还没选过，别的连着也不自己换过去。
    if (!choice)
      return perEmployee(list)
        ? online.find((device) => device.id === ours?.uses)
        : online.find((device) => device.inUse !== false);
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
    // 只有正等着它的那张卡勤快地问：最新的，或者他刚在上面点了连接的。翻回去看的旧卡片、说了「暂不」的，读一次就够。
    refetchInterval: (query) =>
      (place?.latest || (choice?.kind === "here" && justNow)) &&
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
  const { carried, unsure, offer, byItself, busy, error } = useCarryOn({
    place,
    // 换了会作废几步还没问到，就先不给按钮。
    ready: devices.data && !asking ? Boolean(ready) || others.length > 0 : null,
    // 有电脑连着时员工手上没有这个工具，所以问的时候一定都没连着。
    blockedWhenAsked: true,
    hold: !ready,
    // 他在这段对话里说过「暂不」：只给按钮。
    askFirst: declinedBefore,
    before: async (picked, alone) => {
      const id = picked ?? ready?.id;
      // 刚点的「连接」要先到服务器，不然它还当他说的是「暂不」。
      await saidOnCards();
      if (!id || !place || changed()) return false;
      const turn = conversation?.turn;
      const card = place.toolCallId;
      const answer = await chooseDevice(id, {
        card,
        conversation: conversation?.id,
        byItself: alone,
        ...(alone && turn?.how === "well"
          ? {
              press: pressOn(card),
              after: { threadId: turn.threadId, runId: turn.runId },
            }
          : {}),
        ...(gone || toldHere.has(card) ? { again: true } : {}),
      });
      if (answer === "gone") setGone(true);
      if (answer !== "yes") return false;
      toldHere.add(card);
      setUsed(id);
      void queryClient.invalidateQueries({ queryKey: deviceKeys.all });
      // 等服务器答应的这一会儿，他在别的标签页点了「暂不」：不替他说。
      if (changed()) return false;
      goesOn();
      return undefined;
    },
    app: "你的电脑",
    message: COMPUTER_READY_MESSAGE,
  });
  /** 接着做用的是哪一台：说「连接好了」的时候写它的名字，不写后来又上线的。 */
  const usedOne = list.find((device) => device.id === used);
  const able = ready ?? (later ? others[0] : undefined);
  const done = carried || able !== undefined;
  /** 连着，可是员工用的不是它，这张卡片也不会替他换。 */
  const unused =
    !carried && able?.inUse === false && !(ready && byItself && conversation);
  /** 这张卡片上没有换过去的按钮，就指给他在哪里。 */
  const switchElsewhere =
    !offer &&
    (unused || (!done && others.some((device) => device.inUse === false)));
  const own = pairedHere(here, list);
  /** 连上以后会怎样。以前留下的卡片不自己接着做，要他点一下，也照实说。 */
  const then = byItself
    ? "，员工会接着做"
    : place?.latest && conversation && conversation.turn?.how !== "checking"
      ? "，连上后在这里点「继续刚才的事」"
      : "";
  /** 设备模式里这段对话用的那台。 */
  const ourOwn = perEmployee(list)
    ? list.find((device) => device.id === ours?.uses)
    : undefined;
  /** 该用的那台不在线，别的连着：写明是哪一台不在。 */
  const awaited = choice
    ? undefined
    : (ourOwn ?? list.find((device) => device.inUse && !device.online));
  /** 在等别的电脑的，一接着做就不做了。点了连接、连上自己接着做的，也先写明。 */
  const given =
    perEmployee(list) && !carried && !later && (offer || choice)
      ? voids(
          list.flatMap((device) => {
            const steps = ours?.waiting?.[device.id] ?? 0;
            return steps > 0 && device !== ready ? [{ device, steps }] : [];
          }),
          list,
        )
      : "";
  /** 电脑是有的，还没有选用哪一台：哪台连上了都不算，要他点。 */
  const unsaid = !choice && noneChosen(list);
  /** 连满了，再连一台之前要先移除一台。 */
  const full = useFullSeats(own ? 0 : list.length);
  const [removing, setRemoving] = useState<string | null>(null);
  /** 点「暂不」的时候没能替他说（员工还没说完、他在看别的对话），就留给他按。电脑后来自己连上了也一样。 */
  const untold = later && place?.latest && conversation && !told;
  /** 设备端的窗口已经请出来了，正等他在那里点。 */
  const waiting = Boolean(here) && choice?.kind === "here" && justNow;
  const { can } = deviceAbilities({ roots: [], apps: [] }, employeesRunOn);

  return (
    <section
      aria-label="要用到你的电脑"
      className="flex flex-col gap-2.5 rounded-[14px] border border-border bg-card p-3.5 text-[13px] leading-relaxed"
      data-connect-computer={place?.toolCallId ?? ""}
    >
      <p className="flex items-center gap-1.5 font-medium">
        <IconDeviceLaptop aria-hidden className="size-[15px]" />
        {done && !unused ? "你的电脑已经连接" : "这件事要用到你的电脑"}
      </p>
      {done ? (
        <p className="text-muted-foreground" role="status">
          {unsure
            ? UNSURE_CARRIED_ON
            : carried
              ? `${usedOne ? `「${usedOne.name}」` : "电脑"}连接好了，员工接着做刚才的事。`
              : unused && able
                ? `${deviceCalled(able, list)}连上了，不过员工用的不是它，不会自己换过去。`
                : gone
                  ? GONE_ON
                  : `「${able?.name}」现在可以用了。`}
        </p>
      ) : devices.data && !later ? (
        <div className="flex flex-col gap-2 text-muted-foreground">
          {others.length > 0 ? (
            <p role="status">
              {awaited
                ? `${ourOwn ? "这段对话" : "员工"}用的是${deviceCalled(awaited, list)}，它现在不在线。${named(others, list)}连着，不会自己换过去。`
                : unsaid
                  ? `还没有选员工用哪一台电脑。现在连着的有${named(others, list)}。`
                  : !choice
                    ? `现在连着的有${named(others, list)}，不会自己换过去。`
                    : `${named(others, list)}现在连上了。${
                        choice?.kind === "open"
                          ? "你点过「暂不」"
                          : "它不是你要连接的那台"
                      }，所以员工没有接着做。`}
              {offer
                ? gone
                  ? GONE_ON
                  : `要用${others.length > 1 ? "其中一台" : "它"}，请点下面的按钮。`
                : ""}
              {offer && !gone && perEmployee(list)
                ? "只换这段对话里的事，其他对话不变。"
                : ""}
            </p>
          ) : own ? (
            <p>
              「{own.name}
              」就是这台电脑，现在没有连上服务器。刚打开的话等一下就会连上
              {!choice || choice.kind === "here" ? then : ""}
              ；一直连不上，就重新连接一次。
            </p>
          ) : list.length > 0 ? (
            <p>
              {named(list)}
              {list.length > 1 ? "都" : ""}不在线。还在用的话，打开它上面的「
              {productName()} 设备端」，通常会自动连上
              {unsaid ? "，连上后在这里选用它" : choice ? "" : then}。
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
              {here ? "这台" : "现在用的这台"}。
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
                一直有效，退出设备端再打开会自动连上。随时可以在「电脑与设备」里移除这台电脑。
              </p>
            </div>
          )}
        </div>
      ) : null}
      {full && !done && !later ? (
        <ul className="grid gap-2">
          {list.map((device) => (
            <li className="grid gap-2" key={device.id}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1 basis-48">
                  <p className="break-words">{device.name}</p>
                  <p className="text-muted-foreground">
                    {deviceFacts(device, list).join(" · ")}
                  </p>
                </div>
                <Button
                  aria-label={`移除 ${device.name}`}
                  onClick={() => setRemoving(device.id)}
                  size="sm"
                  variant="outline"
                >
                  移除
                </Button>
              </div>
              {removing === device.id ? (
                <RemoveDevice
                  device={device}
                  here={false}
                  onClose={() => setRemoving(null)}
                />
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {given ? <p className="text-muted-foreground">{given}</p> : null}
      {waiting && !done ? (
        <p className="text-muted-foreground" role="status">
          设备端的窗口已经打开，请在那里确认。窗口关掉了，就在这里再点一次。
        </p>
      ) : null}
      {offer && !later ? (
        <div className="flex flex-wrap gap-2">
          {ready ? (
            <Button disabled={busy} onClick={() => offer()} size="sm">
              {gone
                ? "再说一次"
                : ourOwn && ourOwn !== ready
                  ? `改用${deviceCalled(ready, list)}继续`
                  : "继续刚才的事"}
            </Button>
          ) : (
            others.map((device) => (
              <Button
                className="h-auto min-h-7 max-w-full shrink whitespace-normal py-1 text-left [overflow-wrap:anywhere]"
                disabled={busy}
                key={device.id}
                onClick={() => offer(device.id)}
                size="sm"
                variant="outline"
              >
                {ourOwn
                  ? `改用${deviceCalled(device, list)}继续`
                  : others.length > 1
                    ? `用${deviceCalled(device, list)}继续`
                    : "用它继续"}
              </Button>
            ))
          )}
        </div>
      ) : null}
      {switchElsewhere ? (
        <p className="text-muted-foreground">
          {others.length > 1 ? "要用其中一台" : "要用它"}，去
          <Link
            className="mx-0.5 underline underline-offset-2"
            hash="my-devices"
            onClick={() => conversation?.leave()}
            to="/settings/devices"
          >
            电脑与设备
          </Link>
          点「{noneChosen(list) ? "用这台" : "改用这台"}」。
        </p>
      ) : null}
      {error && !carried ? (
        <p className="text-destructive" role="alert">
          {error.message}
        </p>
      ) : null}
      {devices.data && (!done || (untold && !carried)) ? (
        later ? (
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-muted-foreground" role="status">
              {done ? "你点过「暂不」。" : "先不连接，什么都没有打开。"}
            </p>
            {untold ? (
              <Button onClick={goWithout} size="sm" variant="outline">
                不用电脑，请继续
              </Button>
            ) : null}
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
            {full || own?.online ? null : here ? (
              <Button
                onClick={askHere}
                size="sm"
                variant={own ? "outline" : "default"}
              >
                {own ? "重新连接这台电脑" : "连接这台电脑"}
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
                goWithout();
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
