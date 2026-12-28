import { ButtonStyle } from "discord.js";
import type { PanelEmojiName } from "./panel.emojis.js";

interface PanelButtonDef {
  feature: string;
  action: string;
  label: string;
  style: ButtonStyle;
  emoji?: PanelEmojiName;
}

/**
 * 패널 버튼 정의 모음 (customId · 라벨 · 색 · 아이콘)
 * 각 담당자는 registerHandler(feature, ...)에서 같은 feature/action을 처리해야 한다.
 *
 * TODO(합의 필요): task·issue·alert 버튼 이름은 담당자와 합의 전 임시 이름이다.
 */
export const PANEL_BUTTONS = {
  notionConnect: { feature: "notion", action: "connect", label: "Notion 연결", style: ButtonStyle.Primary, emoji: "notion" },
  notionSettings: { feature: "notion", action: "settings", label: "Notion 설정", style: ButtonStyle.Secondary, emoji: "notion" },
  githubConnect: { feature: "github", action: "connect", label: "GitHub 연결", style: ButtonStyle.Success, emoji: "github" },
  githubChange: { feature: "github", action: "change", label: "GitHub 설정", style: ButtonStyle.Secondary, emoji: "github" },
  githubAccount: { feature: "github", action: "accountInfo", label: "GitHub 계정", style: ButtonStyle.Secondary },

  taskCreate: { feature: "task-create", action: "create", label: "태스크 생성", style: ButtonStyle.Primary },
  taskEdit: { feature: "task-edit", action: "edit", label: "태스크 수정", style: ButtonStyle.Secondary },
  taskDelete: { feature: "task-delete", action: "delete", label: "태스크 삭제", style: ButtonStyle.Danger },
  issueCreate: { feature: "issue", action: "create", label: "이슈 생성", style: ButtonStyle.Primary },
  issueList: { feature: "issue", action: "list", label: "이슈 조회", style: ButtonStyle.Secondary },
  alertSubscribe: { feature: "alert", action: "subscribe", label: "알림 등록", style: ButtonStyle.Secondary },
  alertSettings: { feature: "alert", action: "settings", label: "알림 설정", style: ButtonStyle.Secondary },
} as const satisfies Record<string, PanelButtonDef>;

export type PanelButtonKey = keyof typeof PANEL_BUTTONS;
