import { Link } from "@tanstack/react-router";
import type { NewBotSheet } from "@/components/agents/new-bot-sheet";

export function SidebarToggleStub() {
  return <button type="button">Toggle sidebar</button>;
}

// Exercise the recipient picker's creation handoff without running the separate creation flow.
export function NewBotCreationStub({
  open,
  onClose,
  onCreated,
}: Parameters<typeof NewBotSheet>[0]) {
  return (
    <>
      {open ? (
        <div role="dialog" aria-label="New Bot">
          <button type="button" onClick={onClose}>
            Cancel creation
          </button>
          <button type="button" onClick={() => onCreated("created-bot")}>
            Finish creation
          </button>
          {/*
           * The success page's「选模型并开始对话」as the wizard draws it with `setupHistory="push"`: it
           * hands the new Bot to `onCreated` first, then the link pushes the Bot's setup page.
           */}
          <Link
            onClick={() => onCreated("created-bot")}
            params={{ agentId: "created-bot" }}
            to="/bots/$agentId/setup"
          >
            Choose a model
          </Link>
        </div>
      ) : null}
    </>
  );
}
