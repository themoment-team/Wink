import { ActionRowBuilder, ButtonBuilder, Colors, EmbedBuilder } from "discord.js";
import type { Project } from "../../generated/prisma/client.js";
import { buildCustomId } from "../../global/interaction/index.js";
import { PANEL_BUTTONS, type PanelButtonKey } from "./panel.buttons.js";
import { panelEmoji } from "./panel.emojis.js";

export interface PanelMessage {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
}

export function isNotionConnected(project: Project): boolean {
  return project.notionDatabaseId != null;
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
  notion: boolean;
  repo: string | null;
}

function panelEmbed({ notion, repo }: PanelState): EmbedBuilder {
  if (notion && repo !== null) {
    return new EmbedBuilder().setColor(Colors.Green).setTitle(repoName(repo));
  }

  // 연결 안 됨은 "-#"(작은 회색 글씨)로 흐리게, 연결되면 일반 글씨
  const notionLine = notion ? "🔹 Notion: 연결됨" : "-# 🔸 Notion: 연결 안 됨";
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
  if (notion && repo !== null) {
    return [
      buttonRow(["taskCreate", "taskEdit", "taskDelete", "issueCreate", "alertSubscribe"], projectId),
      buttonRow(["notionSettings"], projectId),
    ];
  }
  const keys: PanelButtonKey[] = [];
  keys.push(notion ? "notionSettings" : "notionConnect");
  if (repo === null) keys.push("githubConnect");
  return [buttonRow(keys, projectId)];
}

export function buildPanelMessage(project: Project): PanelMessage {
  const state = { notion: isNotionConnected(project), repo: connectedRepo(project) };
  return { embeds: [panelEmbed(state)], components: panelComponents(state, project.id) };
}

/**
 * project 행을 만들기 전에 먼저 올리는 메시지 (메시지 ID를 얻기 위함)
 * 버튼은 customId에 project.id가 필요해서 project 생성 후 붙인다.
 */
export function buildNewPanelMessage(): PanelMessage {
  return { embeds: [panelEmbed({ notion: false, repo: null })], components: [] };
}
