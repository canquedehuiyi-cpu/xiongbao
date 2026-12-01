import { useState } from "react";
import { Button } from "@/components/ui/button";
import { redactDiagnostic } from "@/lib/settings/redact";

/*
 * 有效状态每行可展开的「诊断详情」（spec §5.5）：员工、原因码、工具名、读取出错的原因和请求 ID，可复制。
 * 只给团队版管理员和个人版（调用方用 `showsToAdminOrPersonal` 判断），日常用户只看见能做的那一步。
 *
 * 显示和复制的都是脱敏后的文字：服务器的原话偶尔带着它收到的请求头或密钥。
 */

export function StatusDiagnostics({ lines }: { lines: string[] }) {
  const [copied, setCopied] = useState(false);
  if (lines.length === 0) return null;
  const shown = lines.map(redactDiagnostic);
  const copy = () => {
    void navigator.clipboard
      ?.writeText(shown.join("\n"))
      .then(() => setCopied(true))
      .catch(() => setCopied(false));
  };
  return (
    <details className="relative z-10 mt-1 text-muted-foreground text-xs">
      <summary className="cursor-pointer select-none">诊断详情</summary>
      <div className="mt-1 flex items-start gap-2">
        <ul className="min-w-0 flex-1 space-y-0.5 break-all">
          {shown.map((line, index) => (
            // 同一行可能重复出现（两位员工同一个原因码），用位置区分。
            // biome-ignore lint/suspicious/noArrayIndexKey: 只读的一列文字，顺序不变。
            <li key={index}>{line}</li>
          ))}
        </ul>
        <Button onClick={copy} size="xs" type="button" variant="outline">
          {copied ? "已复制" : "复制"}
        </Button>
      </div>
    </details>
  );
}
