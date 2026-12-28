import { IconDeviceDesktop } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { useComputerControl } from "@/lib/computers/use-control";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import {
  devicesSummaryQueryOptions,
  type RegisteredDevice,
} from "@/lib/devices/queries";
import { sidebarQueryOptions } from "@/lib/threads/sidebar";
import type { SidebarEnvironment } from "../../../../shared/conversation-sidebar";

export type ComputerControlMode = "none" | "checking" | "unpaired" | "poll";

/**
 * Decides whether the chat header should poll `/api/computers/:botId/control`.
 *
 * Strictly fail-closed: polling and wheel-ownership protection are skipped ONLY when the deployment
 * is explicitly in `device` mode (no cloud computer) AND there is confirmed evidence of zero paired
 * devices. Loading capabilities errors, failed device/sidebar reads, cloud mode, non-owner views
 * without explicit server confirmation, and any paired device (online OR offline) ALL keep polling.
 */
export function computerControlMode(input: {
  computerId: string | undefined;
  employeesRunOn: "cloud" | "device" | undefined;
  capabilitiesError: boolean;
  ownedByViewer: boolean;
  sidebarEnvironment?: Pick<
    SidebarEnvironment,
    "kind" | "deviceName" | "unpaired"
  > | null;
  sidebarError?: boolean;
  devices?: readonly RegisteredDevice[];
  devicesError?: boolean;
}): ComputerControlMode {
  if (!input.computerId) return "none";
  if (input.capabilitiesError) return "poll";
  if (input.employeesRunOn === undefined) return "checking";
  if (input.employeesRunOn === "cloud") return "poll";
  if (input.sidebarEnvironment?.deviceName) return "poll";
  if (input.ownedByViewer) {
    if (input.devicesError || input.sidebarError) return "poll";
    if (input.devices !== undefined) {
      return input.devices.length === 0 ? "unpaired" : "poll";
    }
    return "checking";
  }
  if (
    !input.sidebarError &&
    input.sidebarEnvironment?.kind === "device" &&
    input.sidebarEnvironment.unpaired === true
  ) {
    return "unpaired";
  }
  return "poll";
}

export function useComputerControlMode(input: {
  computerId: string | undefined;
  ownedByViewer: boolean;
  threadId?: string;
  sidebarEnabled?: boolean;
}): ComputerControlMode {
  const capabilities = useQuery(deploymentCapabilitiesQueryOptions());
  const employeesRunOn = capabilities.data?.employeesRunOn;
  const checkDevices = Boolean(
    input.computerId && input.ownedByViewer && employeesRunOn === "device",
  );
  const devices = useQuery({
    ...devicesSummaryQueryOptions(),
    enabled: checkDevices,
  });
  const readSidebar = Boolean(
    input.computerId &&
      input.threadId &&
      input.sidebarEnabled !== false &&
      employeesRunOn === "device",
  );
  const sidebar = useQuery({
    ...sidebarQueryOptions({ threadId: input.threadId ?? "" }),
    enabled: readSidebar,
    refetchInterval: false,
  });
  return computerControlMode({
    computerId: input.computerId,
    employeesRunOn,
    capabilitiesError: capabilities.isError,
    ownedByViewer: input.ownedByViewer,
    sidebarEnvironment: sidebar.data?.environment ?? null,
    sidebarError: readSidebar ? sidebar.isError && !sidebar.data : false,
    devices: checkDevices ? devices.data : undefined,
    devicesError: checkDevices ? devices.isError && !devices.data : false,
  });
}

/** The same ownership action appears in chat, the computer sidebar, and the full-size viewer. */
export function ComputerControlButton({
  computerId,
  onTakeControl,
  prominent = false,
}: {
  computerId: string;
  onTakeControl?: () => void;
  /** Take control drawn solid rather than outlined: where it is the one action offered, over the Bot's screen. */
  prominent?: boolean;
}) {
  const { control, busy, problem, change, someoneElse } =
    useComputerControl(computerId);
  // Someone else's wheel is not the person's to hand back, and not theirs to take from under them either.
  const human = control?.holder === "human" && !someoneElse;
  return (
    <div className="flex flex-col items-start gap-1">
      <Button
        size="sm"
        variant={human || prominent ? "default" : "outline"}
        disabled={busy || !control || control.transitioning || someoneElse}
        aria-busy={busy || control?.transitioning}
        onClick={async () => {
          if (await change?.(human ? "release" : "take")) {
            if (!human) onTakeControl?.();
          }
        }}
      >
        {human ? "交还" : "接管"}
      </Button>
      {control?.transitioning ? (
        <span className="text-xs text-muted-foreground" role="status">
          正在完成当前动作…
        </span>
      ) : null}
      {problem ? (
        <span className="max-w-64 text-xs text-destructive" role="alert">
          {problem}
        </span>
      ) : null}
    </div>
  );
}

export function ComputerChatControls({
  computerId,
  open,
  onOpenChange,
  controlMode = computerId ? "poll" : "none",
}: {
  computerId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Defaults to `"poll"` so existing callers keep full control polling unless explicitly confirmed unpaired. */
  controlMode?: ComputerControlMode;
}) {
  const active = Boolean(computerId) && controlMode === "poll";
  const unpaired = controlMode === "unpaired";
  const { control, someoneElse } = useComputerControl(computerId ?? "", active);
  const needsYou = Boolean(
    active &&
      control &&
      (control.requested ||
        (control.holder === "human" && !someoneElse) ||
        control.recoveryRequired ||
        control.secretWanted !== undefined),
  );
  const promptKey = needsYou
    ? `${computerId}:${control?.secretWanted ?? control?.request?.id ?? "human"}`
    : null;
  const shownPrompt = useRef<string | null>(null);
  useEffect(() => {
    if (shownPrompt.current === promptKey) return;
    shownPrompt.current = promptKey;
    // Surface each new prompt once; closing the Computer remains a real dismissal.
    if (promptKey) onOpenChange(true);
  }, [promptKey, onOpenChange]);
  return (
    <div className="flex items-start gap-1.5">
      <Button
        size="sm"
        variant={open ? "secondary" : "ghost"}
        aria-label={unpaired ? "未连接电脑" : open ? "关闭电脑" : "打开电脑"}
        aria-expanded={unpaired ? false : open}
        data-computer-state={controlMode}
        disabled={!active}
        onClick={() => onOpenChange(!open)}
        title={unpaired ? "尚未配对电脑" : undefined}
      >
        <IconDeviceDesktop className="size-4" />
        {unpaired ? "未连接" : "电脑"}
        {needsYou ? (
          <span
            className="size-2 rounded-full bg-amber-500"
            role="img"
            aria-label="需要你"
          />
        ) : null}
      </Button>
      {computerId && active ? (
        <ComputerControlButton
          computerId={computerId}
          onTakeControl={() => onOpenChange(true)}
        />
      ) : null}
    </div>
  );
}
