import { approvalAmounts, approvalContent } from "@xiongbao/shared/tool-name";
import { cn } from "@/lib/utils";
import { FoldedLines, FoldedText } from "./folded";

/**
 * 「要执行的内容」：审批在决定之前给人看的那一块，对话里的卡片、审批列表和详情页画的是同一块（线上审计 P1
 * 「命令审批可读」）。
 *
 * 命令：命令原文（等宽、保留换行）、执行位置、文件夹命令的读写权限、超时。其余动作：在本人的哪台电脑上，参数一行一项（`approvalDetails`）。内容是服务端
 * 已经脱敏的参数，这里只读，不放任何能改写它的输入框。
 *
 * `fold` 时，命令以外的动作收在「查看具体内容」里（对话里的卡片用：点击、输入这些标题已经说清楚了）；命令总是
 * 摊开，因为要批准的就是它。哪一种都不悄悄截断：太长的先摆开头，写明还有多少没显示，点开看全部（`FoldedText`）。
 */
export function ApprovalContent({
  request,
  fold = false,
  className,
}: {
  request: {
    id: string;
    action: {
      toolRef: string;
      scope: string;
      args: unknown;
      target?: unknown;
      computer?: string;
    };
  };
  fold?: boolean;
  className?: string;
}) {
  const content = approvalContent(request.action);
  if (!content) return null;
  const frame = cn(
    "m-0 flex flex-col gap-2 rounded-[9px] border border-border bg-background p-3 text-[13px]",
    className,
  );
  if (content.kind === "command")
    return (
      <dl
        aria-label="要执行的内容"
        className={frame}
        data-approval-content={request.id}
      >
        <div className="flex flex-col gap-1">
          <dt className="text-[12px] text-muted-foreground">命令</dt>
          <dd className="m-0">
            <pre className="m-0 whitespace-pre-wrap break-words font-mono text-[12.5px]">
              <FoldedText text={content.command} />
            </pre>
          </dd>
        </div>
        {content.where ? <Line label="执行位置" value={content.where} /> : null}
        {content.access ? <Line label="权限" value={content.access} /> : null}
        {content.timeout ? <Line label="超时" value={content.timeout} /> : null}
      </dl>
    );
  const lines = (
    <dl aria-label="要执行的内容" className="m-0 flex flex-col gap-2">
      <FoldedLines lines={content.fields} />
    </dl>
  );
  if (!fold)
    return (
      <div className={frame} data-approval-content={request.id}>
        {lines}
      </div>
    );
  const amounts = approvalAmounts(request.action);
  return (
    // Not a flex column: a closed <details> keeps the gap under its summary.
    <details
      className={cn(
        "m-0 rounded-[9px] border border-border bg-background px-3 py-2 text-[13px]",
        className,
      )}
      data-approval-content={request.id}
    >
      <summary className="cursor-pointer text-muted-foreground">
        查看具体内容
        {/* 收着的时候也说得出有多少：发给 25 个人的邮件，不点开也看得到是 25 个人。 */}
        {amounts ? `（${amounts}）` : null}
      </summary>
      <div className="pt-2">{lines}</div>
    </details>
  );
}

function Line({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-[12px] text-muted-foreground">{label}</dt>
      <dd className="m-0 whitespace-pre-wrap break-words">{value}</dd>
    </div>
  );
}
