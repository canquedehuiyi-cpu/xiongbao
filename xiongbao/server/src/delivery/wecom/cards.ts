import { randomUUID } from "node:crypto";
import { productName } from "../../brand";
import type { InteractiveCard } from "../cards";

/**
 * 将平台无关的 `InteractiveCard` 渲染为企业微信原生 `template_card`（路线图 T-12）。
 *
 * 安全与协议要点：
 * - 按钮 `key` 使用 `CardActionSigner` 的紧凑 `xbca2.` 格式（严格 `<= 128` 字节，匹配企业微信上限），
 *   不暴露审批 ID / 任务 ID / 用户 ID；
 * - 底线或 `hand_off` 操作（`offerConversation === false`）绝不渲染「这次对话里都允许」按钮；
 * - 已处理卡片（`resolved`）以 `text_notice` 形态更新，彻底移除所有交互按钮。
 */

export type WeComTemplateCard = Record<string, unknown>;

type WeComButton = {
  text: string;
  style: 1 | 2 | 3 | 4;
  key: string;
};

function jumpListFor(
  label: string,
  url: string | null,
): Record<string, unknown>[] | undefined {
  if (!url) return undefined;
  return [{ type: 1, title: label, url }];
}

function buttonCard(input: {
  title: string;
  desc: string;
  subTitle: string;
  buttons: WeComButton[];
  detailLabel?: string;
  detailUrl?: string | null;
  taskId?: string;
}): WeComTemplateCard {
  const jumpList = jumpListFor(
    input.detailLabel ?? `在${productName()}里查看`,
    input.detailUrl ?? null,
  );
  return {
    card_type: "button_interaction",
    task_id: input.taskId ?? `xbwc_${randomUUID().replace(/-/g, "")}`,
    main_title: {
      title: input.title,
      desc: input.desc,
    },
    sub_title_text: input.subTitle,
    button_list: input.buttons,
    ...(jumpList ? { jump_list: jumpList } : {}),
  };
}

function textNoticeCard(input: {
  title: string;
  desc?: string;
  subTitle: string;
  url?: string | null;
  urlLabel?: string;
}): WeComTemplateCard {
  const hasUrl = Boolean(input.url);
  return {
    card_type: "text_notice",
    main_title: {
      title: input.title,
      ...(input.desc ? { desc: input.desc } : {}),
    },
    sub_title_text: input.subTitle,
    ...(hasUrl && input.url
      ? {
          card_action: { type: 1, url: input.url },
          jump_list: [
            {
              type: 1,
              title: input.urlLabel ?? `在${productName()}里查看`,
              url: input.url,
            },
          ],
        }
      : {
          card_action: { type: 0 },
        }),
  };
}

export function renderWeComTemplateCard(
  card: InteractiveCard,
  taskId?: string,
): WeComTemplateCard {
  switch (card.kind) {
    case "approval": {
      const where = card.conversationTitle
        ? `（所在对话：${card.conversationTitle}）`
        : "";
      const unshown = card.unshown ? `\n${card.unshown}` : "";
      const subTitle = card.handedOff
        ? `【${card.botName}】需要你亲自完成：${card.phrase}${where}${unshown}`
        : `【${card.botName}】请求许可：${card.phrase}${where}${unshown}`;
      const buttons: WeComButton[] = card.handedOff
        ? [
            { text: "我已完成", style: 1, key: card.actions.primaryToken },
            { text: "不做", style: 3, key: card.actions.denyToken },
          ]
        : [
            { text: "批准一次", style: 1, key: card.actions.primaryToken },
            { text: "拒绝", style: 3, key: card.actions.denyToken },
            ...(card.offerConversation && card.actions.conversationToken
              ? [
                  {
                    text: "本次对话允许",
                    style: 2 as const,
                    key: card.actions.conversationToken,
                  },
                ]
              : []),
          ];
      return buttonCard({
        title: "等你确认",
        desc: `来自 ${card.botName}`,
        subTitle,
        buttons,
        // 上面的说明太长时手机上可能显示不全，卡片底部的链接总在：内容没列全的，链接直接写明去哪里看全。
        detailLabel: card.unshown
          ? "到「待审批」里看全"
          : `在${productName()}里看详情`,
        detailUrl: card.detailUrl,
        taskId,
      });
    }

    case "handin": {
      const subTitle = card.summary
        ? `【${card.botName}】已提交「${card.taskTitle}」，待你验收。\n${card.summary}`
        : `【${card.botName}】已提交「${card.taskTitle}」，待你验收。`;
      return buttonCard({
        title: "交付待验收",
        desc: `来自 ${card.botName}`,
        subTitle,
        buttons: [
          { text: "验收通过", style: 1, key: card.actions.acceptToken },
        ],
        detailLabel: "打开卡片 / 退回修改",
        detailUrl: card.detailUrl,
        taskId,
      });
    }

    case "overdue": {
      const due = card.dueLabel ? `（原定 ${card.dueLabel}）` : "";
      return buttonCard({
        title: "任务逾期提醒",
        desc: `来自 ${card.botName}`,
        subTitle: `【${card.botName}】负责的「${card.taskTitle}」已逾期${due}。`,
        buttons: [
          { text: "再催一下", style: 1, key: card.actions.nudgeToken },
          { text: "取消任务", style: 3, key: card.actions.cancelToken },
        ],
        detailLabel: "打开卡片 / 准许延期",
        detailUrl: card.detailUrl,
        taskId,
      });
    }

    case "briefing": {
      return textNoticeCard({
        title: card.title,
        subTitle: card.body,
        url: card.boardUrl,
        urlLabel: "打开看板",
      });
    }

    case "pick_agent": {
      const buttons: WeComButton[] = card.choices.slice(0, 6).map((choice) => ({
        text: choice.title ? `${choice.name}·${choice.title}` : choice.name,
        style: 2,
        key: choice.token,
      }));
      return buttonCard({
        title: card.title,
        desc: "选择员工",
        subTitle: card.hint,
        buttons,
        taskId,
      });
    }

    case "resolved": {
      return textNoticeCard({
        title: card.title,
        subTitle: card.summary,
        url: card.detailUrl,
        urlLabel: `在${productName()}里查看`,
      });
    }
  }
}
