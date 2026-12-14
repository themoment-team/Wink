import { escapeMarkdown } from "discord.js";

/** Notion 제목은 다른 멤버가 작성할 수 있으므로 가짜 링크와 Markdown을 막는다. */
export function safeTaskTitle(title: string): string {
  const noLinks = title.replaceAll("[", "［").replaceAll("]", "］").replaceAll("://", ":\u200b//");
  return escapeMarkdown(noLinks);
}
