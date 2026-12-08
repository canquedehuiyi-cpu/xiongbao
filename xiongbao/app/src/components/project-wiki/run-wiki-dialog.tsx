import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { runProjectWikiMutationOptions } from "@/lib/project-wiki/mutations";
import { projectWikiWritersQueryOptions } from "@/lib/project-wiki/queries";

export type RunWikiMode = "generate" | "update";

const COPY: Record<
  RunWikiMode,
  { title: string; description: string; submit: string }
> = {
  generate: {
    title: "生成说明书",
    description:
      "选一位员工来写。它在设备上读这个项目的代码，分几轮写完，你不用守着。",
    submit: "开始生成",
  },
  update: {
    title: "更新说明书",
    description: "选一位员工来更新。还对得上的页会留着，你改过的页不会被覆盖。",
    submit: "开始更新",
  },
};

/**
 * 生成 / 更新说明书: pick one of the person's own Bots and start it on the project's wiki. Shared by
 * the knowledge screen and the projects page. The dialog closes once the server has taken the run;
 * the status it answers is what the screen behind shows next.
 */
export function RunWikiDialog({
  mode,
  onOpenChange,
  open,
  projectId,
}: {
  mode: RunWikiMode;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  projectId: string;
}) {
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      {/* Drawn only while open, so a closed and reopened dialog starts from the server's default. */}
      {open ? (
        <RunWikiForm
          mode={mode}
          onDone={() => onOpenChange(false)}
          projectId={projectId}
        />
      ) : null}
    </Dialog>
  );
}

function RunWikiForm({
  mode,
  onDone,
  projectId,
}: {
  mode: RunWikiMode;
  onDone: () => void;
  projectId: string;
}) {
  const writers = useQuery(projectWikiWritersQueryOptions(projectId));
  // The provider's client, as on the two screens this opens from (their tests give it their own).
  const queryClient = useQueryClient();
  const run = useMutation(runProjectWikiMutationOptions(queryClient));
  const [picked, setPicked] = useState<string | null>(null);
  const name = useId();
  const copy = COPY[mode];
  const agents = writers.data?.agents ?? [];
  const chosen =
    picked ??
    (agents.some((agent) => agent.id === writers.data?.defaultAgentId)
      ? (writers.data?.defaultAgentId ?? null)
      : null);

  const start = () => {
    if (!chosen) return;
    run.mutate({ projectId, agentId: chosen }, { onSuccess: onDone });
  };

  return (
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{copy.title}</DialogTitle>
        <DialogDescription>{copy.description}</DialogDescription>
      </DialogHeader>
      <DialogBody className="mt-4 overflow-y-auto">
        {writers.isPending ? null : writers.error ? (
          <p className="text-destructive text-sm" role="alert">
            {writers.error.message}
          </p>
        ) : agents.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            你还没有能用这个项目的员工。
          </p>
        ) : (
          <fieldset className="flex flex-col gap-2 text-sm">
            <legend className="mb-1 font-medium">由谁来写</legend>
            {agents.map((agent) => (
              <label className="flex items-center gap-2" key={agent.id}>
                <input
                  checked={chosen === agent.id}
                  name={name}
                  onChange={() => setPicked(agent.id)}
                  type="radio"
                  value={agent.id}
                />
                {agent.name}
              </label>
            ))}
          </fieldset>
        )}
        {run.error ? (
          <p className="text-destructive text-sm" role="alert">
            {run.error.message}
          </p>
        ) : null}
      </DialogBody>
      <DialogFooter className="mt-4">
        <Button onClick={onDone} size="sm" type="button" variant="outline">
          取消
        </Button>
        <Button disabled={!chosen || run.isPending} onClick={start} size="sm">
          {run.isPending ? "正在开始…" : copy.submit}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
