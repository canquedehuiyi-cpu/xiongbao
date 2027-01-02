import { productName } from "../../brand";
import { formatCardFallbackText, type InteractiveCard } from "../cards";

/**
 * 将平台无关的 `InteractiveCard` 渲染为钉钉交互卡片数据与 Markdown 降级消息（路线图 T-12）。
 *
 * 安全铁律：
 * - 所有按钮回调载荷仅包含 `{ xb_action: <不透明加密令牌> }`，绝不暴露内部审批 ID 或任务 ID；
 * - 底线或 `hand_off` 操作（`offerConversation === false`）绝不渲染「这次对话里都允许」按钮；
 * - 已处理卡片（`resolved`）按钮列表为空，避免重复操作。
 */

export type DingTalkCardActionButton = {
  label: string;
  style: "primary" | "default" | "danger";
  value?: { xb_action: string };
  url?: string;
  inputField?: { name: string; placeholder: string };
};

export type DingTalkCardData = {
  cardParamMap: Record<string, string>;
};

export type DingTalkMarkdownPayload = {
  title: string;
  text: string;
};

function actionBtn(
  label: string,
  token: string,
  style: "primary" | "default" | "danger" = "default",
  inputField?: { name: string; placeholder: string },
): DingTalkCardActionButton {
  return {
    label,
    style,
    value: { xb_action: token },
    ...(inputField ? { inputField } : {}),
  };
}

function linkBtn(label: string, url: string): DingTalkCardActionButton {
  return { label, style: "default", url };
}

function packCard(
  title: string,
  tone: "blue" | "orange" | "green" | "grey" | "red",
  body: string,
  actions: DingTalkCardActionButton[],
): DingTalkCardData {
  return {
    cardParamMap: {
      title,
      tone,
      body,
      actions: JSON.stringify(actions),
    },
  };
}

export function renderDingTalkCardData(
  card: InteractiveCard,
): DingTalkCardData {
  switch (card.kind) {
    case "approval": {
      const where = card.conversationTitle
        ? `\n所在对话：**${card.conversationTitle}**`
        : "";
      const unshown = card.unshown ? `\n${card.unshown}` : "";
      const body = card.handedOff
        ? `**【${card.botName}】**需要你亲自完成：\n${card.phrase}${where}${unshown}`
        : `**【${card.botName}】**请求许可：\n${card.phrase}${where}${unshown}`;
      const buttons: DingTalkCardActionButton[] = card.handedOff
        ? [
            actionBtn("我已完成", card.actions.primaryToken, "primary"),
            actionBtn("不做", card.actions.denyToken, "danger"),
          ]
        : [
            actionBtn("批准一次", card.actions.primaryToken, "primary"),
            actionBtn("拒绝", card.actions.denyToken, "danger"),
            ...(card.offerConversation && card.actions.conversationToken
              ? [
                  actionBtn(
                    "这次对话里都允许",
                    card.actions.conversationToken,
                    "default",
                  ),
                ]
              : []),
          ];
      if (card.detailUrl) {
        buttons.push(linkBtn(`在${productName()}里看详情`, card.detailUrl));
      }
      return packCard("等你确认", "orange", body, buttons);
    }

    case "handin": {
      const lines = [
        `**【${card.botName}】**已提交「**${card.taskTitle}**」，待你验收。`,
      ];
      if (card.summary) lines.push(card.summary);
      const buttons: DingTalkCardActionButton[] = [
        actionBtn("验收通过", card.actions.acceptToken, "primary"),
        actionBtn("退回修改", card.actions.returnToken, "danger", {
          name: "return_reason",
          placeholder: "请填写退回原因",
        }),
      ];
      if (card.detailUrl) {
        buttons.push(linkBtn("打开卡片", card.detailUrl));
      }
      return packCard("交付待验收", "blue", lines.join("\n"), buttons);
    }

    case "overdue": {
      const due = card.dueLabel ? `\n原定时间：**${card.dueLabel}**` : "";
      const buttons: DingTalkCardActionButton[] = [
        actionBtn("再催一下", card.actions.nudgeToken, "primary"),
        actionBtn("准许延期", card.actions.extendToken, "default", {
          name: "extend_when",
          placeholder: "如：明早10点、今晚18点",
        }),
        actionBtn("取消任务", card.actions.cancelToken, "danger"),
      ];
      if (card.detailUrl) {
        buttons.push(linkBtn("打开卡片", card.detailUrl));
      }
      return packCard(
        "任务逾期提醒",
        "red",
        `**【${card.botName}】**负责的「**${card.taskTitle}**」已逾期。${due}`,
        buttons,
      );
    }

    case "briefing": {
      const buttons: DingTalkCardActionButton[] = card.boardUrl
        ? [linkBtn("打开看板", card.boardUrl)]
        : [];
      return packCard(card.title, "blue", card.body, buttons);
    }

    case "pick_agent": {
      const buttons = card.choices.map((choice) =>
        actionBtn(
          choice.title ? `${choice.name} · ${choice.title}` : choice.name,
          choice.token,
          "default",
        ),
      );
      return packCard(card.title, "blue", card.hint, buttons);
    }

    case "resolved": {
      const tone =
        card.tone === "success"
          ? "green"
          : card.tone === "danger"
            ? "red"
            : "grey";
      const buttons: DingTalkCardActionButton[] = card.detailUrl
        ? [linkBtn(`在${productName()}里查看`, card.detailUrl)]
        : [];
      return packCard(card.title, tone, card.summary, buttons);
    }
  }
}

export function renderDingTalkMarkdown(
  card: InteractiveCard,
): DingTalkMarkdownPayload {
  const title =
    card.kind === "approval"
      ? "等你确认"
      : card.kind === "handin"
        ? "交付待验收"
        : card.kind === "overdue"
          ? "任务逾期提醒"
          : card.title;
  return {
    title,
    text: formatCardFallbackText(card),
  };
}
