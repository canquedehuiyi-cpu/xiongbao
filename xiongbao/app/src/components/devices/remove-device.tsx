import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { removalRisks } from "@/lib/devices/facts";
import { removeDeviceMutationOptions } from "@/lib/devices/mutations";
import type { RegisteredDevice } from "@/lib/devices/queries";

/**
 * 移除一台电脑之前的那一问，画在那台电脑的下面，不弹窗。对话里名额满了的卡片和「电脑与设备」用的是同一个。
 *
 * 它不画在「移除」那个按钮的位置上，所以手快连点两下只会打开它，不会移除。打开以后焦点在「取消」上，再按一下回车
 * 也只是取消。写的几样跟着列表的读数走：问着的时候那台电脑上线了，提醒会跟着变。
 */
export function RemoveDevice({
  device,
  here,
  onClose,
}: {
  device: RegisteredDevice;
  /** 就是眼前这台：这个页面开在它的设备端里。 */
  here: boolean;
  onClose: () => void;
}) {
  const remove = useMutation(removeDeviceMutationOptions(useQueryClient()));
  const cancel = useRef<HTMLButtonElement>(null);
  const opener = useRef<Element | null>(null);
  useEffect(() => {
    opener.current = document.activeElement;
    cancel.current?.focus();
  }, []);
  return (
    <fieldset
      aria-label={`移除「${device.name}」`}
      className="grid min-w-0 gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2"
    >
      <p className="font-medium text-foreground">移除「{device.name}」？</p>
      <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
        {removalRisks(device, here).map((risk) => (
          <li key={risk}>{risk}</li>
        ))}
      </ul>
      {remove.error ? (
        <p className="text-destructive" role="alert">
          {remove.error.message}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          onClick={() => {
            onClose();
            if (opener.current instanceof HTMLElement) opener.current.focus();
          }}
          ref={cancel}
          size="sm"
          variant="outline"
        >
          取消
        </Button>
        <Button
          disabled={remove.isPending}
          onClick={() => remove.mutate(device.id)}
          size="sm"
          variant="destructive"
        >
          {remove.isPending ? "正在移除…" : "确认移除"}
        </Button>
      </div>
    </fieldset>
  );
}
