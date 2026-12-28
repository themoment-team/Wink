import { ActionRowBuilder, ButtonBuilder, Colors, EmbedBuilder, escapeMarkdown } from "discord.js";
import type { Project } from "../../generated/prisma/client.js";
import { buildCustomId } from "../../global/interaction/index.js";
import { PANEL_BUTTONS, type PanelButtonKey } from "./panel.buttons.js";
import { panelEmoji } from "./panel.emojis.js";

export interface PanelMessage {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
}

function connectedRepo(project: Project): string | null {
  return project.githubInstallationId != null ? project.githubRepo : null;
}

export function isGithubConnected(project: Project): boolean {
  return connectedRepo(project) !== null;
}

/** "themoment-team/discord-task-bot" → "discord-task-bot" */
function repoName(githubRepo: string): string {
  return githubRepo.split("/").pop() || githubRepo;
}

function button(key: PanelButtonKey, projectId: number): ButtonBuilder {
  const def = PANEL_BUTTONS[key];
  const builder = new ButtonBuilder()
    .setCustomId(buildCustomId(def.feature, def.action, projectId))
    .setLabel(def.label)
    .setStyle(def.style);
  const emoji = "emoji" in def ? panelEmoji(def.emoji) : undefined;
  if (emoji) builder.setEmoji(emoji);
  return builder;
}

function buttonRow(keys: PanelButtonKey[], projectId: number): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(keys.map((key) => button(key, projectId)));
}

interface PanelState {
  /** 연결된 노션 데이터베이스 ID (연결 안 됐으면 null) */
  notion: string | null;
  repo: string | null;
}

/** 태스크 보드(노션 데이터베이스) 주소 */
export function notionUrl(databaseId: string): string {
  return `https://www.notion.so/${databaseId.replaceAll("-", "")}`;
}

function panelEmbed({ notion, repo }: PanelState): EmbedBuilder {
  if (notion !== null && repo !== null) {
    return new EmbedBuilder()
      .setColor(Colors.Green)
      .setTitle(repoName(repo))
      .setDescription(
        [
          "-# 오늘은 어떤 계획을 세워 볼까요?",
          "",
          `🔹 Notion: 연결됨 · [노션에서 열기](<${notionUrl(notion)}>)`,
          `🔹 GitHub: [${escapeMarkdown(repo)}](<https://github.com/${repo}>)`,
        ].join("\n"),
      );
  }

  // 연결 안 됨은 "-#"(작은 회색 글씨)로 흐리게, 연결되면 일반 글씨
  const notionLine = notion !== null ? "🔹 Notion: 연결됨" : "-# 🔸 Notion: 연결 안 됨";
  const githubLine = repo !== null ? `🔹 GitHub: 연결됨 (${repoName(repo)})` : "-# 🔸 GitHub: 연결 안 됨";

  return new EmbedBuilder()
    .setColor(Colors.Orange)
    .setTitle("Wink를 시작해 볼까요?")
    .setDescription(
      [
        "간단하게 Notion 태스크와 GitHub 이슈를 관리할 수 있어요.",
        "",
        notionLine,
        "- 태스크를 저장할 페이지를 골라요.",
        "",
        githubLine,
        "- 이슈를 만들 저장소를 골라요.",
      ].join("\n"),
    );
}

function panelComponents({ notion, repo }: PanelState, projectId: number): ActionRowBuilder<ButtonBuilder>[] {
  if (notion !== null && repo !== null) {
    return [
      buttonRow(["taskCreate", "taskEdit", "taskDelete"], projectId),
      buttonRow(["issueCreate", "issueList"], projectId),
      buttonRow(["notionSettings", "githubChange", "alertSubscribe", "alertSettings"], projectId),
    ];
  }
  const keys: PanelButtonKey[] = [notion !== null ? "notionSettings" : "notionConnect", repo !== null ? "githubChange" : "githubConnect"];
  if (repo === null) return [buttonRow(keys, projectId)];
  // 이슈·알림은 GitHub만 쓰므로 노션 연결 없이도 보여준다
  return [
    buttonRow(["issueCreate", "issueList"], projectId),
    buttonRow([...keys, "alertSubscribe", "alertSettings"], projectId),
  ];
}

export function buildPanelMessage(project: Project): PanelMessage {
  const state = { notion: project.notionDatabaseId ?? null, repo: connectedRepo(project) };
  return { embeds: [panelEmbed(state)], components: panelComponents(state, project.id) };
}
