import { randomUUID } from "node:crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  StringSelectMenuBuilder,
  escapeMarkdown,
} from "discord.js";
import { prisma } from "../../global/db/index.js";
import { buildCustomId, registerHandler } from "../../global/interaction/index.js";
import { decrypt } from "../../global/util/crypto.js";
import { NotionClient } from "../notion/notion.client.js";

const notion = new NotionClient("", "", new URL("https://localhost/"));
const privateReply = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] as [] } } as const;
const sessions = new Map<string, {
  userId: string;
  databaseId: string | null;
  dataSourceId: string | null;
  tasks: Map<string, { id: string; title: string }>;
  selected?: { id: string; title: string };
  expiresAt: number;
}>();
const activeSessions = new Map<string, string>();
const sessionKey = (projectId: number, userId: string) => `${projectId}:${userId}`;

function createSession(
  projectId: number,
  userId: string,
  databaseId: string | null,
  dataSourceId: string | null,
  tasks: { id: string; title: string }[],
): string {
  const key = sessionKey(projectId, userId);
  const previous = activeSessions.get(key);
  if (previous) sessions.delete(previous);
  const id = randomUUID();
  activeSessions.set(key, id);
  sessions.set(id, {
    userId,
    databaseId,
    dataSourceId,
    tasks: new Map(tasks.map((task) => [task.id, task])),
    expiresAt: Date.now() + 10 * 60_000,
  });
  return id;
}

function sessionFromAction(action: string, prefix: string, projectId: number, userId: string) {
  if (!action.startsWith(`${prefix}-`)) return null;
  const id = action.slice(prefix.length + 1);
  const key = sessionKey(projectId, userId);
  const session = sessions.get(id);
  if (!session || session.userId !== userId || session.expiresAt <= Date.now() || activeSessions.get(key) !== id) {
    sessions.delete(id);
    if (activeSessions.get(key) === id) activeSessions.delete(key);
    return null;
  }
  return { id, key, session };
}

function endSession(id: string, key: string): void {
  sessions.delete(id);
  if (activeSessions.get(key) === id) activeSessions.delete(key);
}

registerHandler("task-delete", async (interaction, action, projectId, project) => {
  if (projectId === null || !project) return;
  if (action === "delete" && interaction.isButton()) {
    if (interaction.message.id !== project.panelMessageId.toString()) {
      await interaction.reply({ ...privateReply, content: "현재 패널에서 다시 눌러 주세요." });
      return;
    }
    if (!project.notionDataSourceId) {
      await interaction.reply({ ...privateReply, content: "먼저 노션을 연결하고 테스크 보드를 설정해 주세요." });
      return;
    }
    const connection = await prisma.notionConnection.findUnique({ where: { guildId: project.guildId } });
    if (!connection) {
      await interaction.reply({ ...privateReply, content: "노션 연결을 확인할 수 없어요. 노션 설정에서 다시 연결해 주세요." });
      return;
    }
    await interaction.deferReply(privateReply);
    const tasks = await notion.tasks(decrypt(connection.accessToken), project.notionDataSourceId);
    if (!tasks.length) {
      await interaction.editReply({ content: "보드에 태스크가 없어요.", components: [] });
      return;
    }
    const sessionId = createSession(
      projectId, interaction.user.id, project.notionDatabaseId, project.notionDataSourceId, tasks,
    );
    const menu = new StringSelectMenuBuilder().setCustomId(buildCustomId("task-delete", `select-${sessionId}`, projectId))
      .setPlaceholder("삭제할 태스크 선택")
      .addOptions(tasks.map(({ id, title }) => ({ label: title.slice(0, 100), value: id })));
    await interaction.editReply({ content: "삭제할 태스크를 골라 주세요.",
      components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)] });
    return;
  }

  const step = action.slice(0, action.indexOf("-") < 0 ? action.length : action.indexOf("-"));
  const active = sessionFromAction(action, step, projectId, interaction.user.id);
  if (!active) {
    if (interaction.isButton() || interaction.isStringSelectMenu()) {
      await interaction.reply({ ...privateReply, content: "이 화면의 요청은 만료됐어요. 패널에서 다시 시작해 주세요." });
    }
    return;
  }
  const { id, key, session } = active;

  if (step === "select" && interaction.isStringSelectMenu()) {
    const selected = session.tasks.get(interaction.values[0] ?? "");
    if (!selected) {
      await interaction.reply({ ...privateReply, content: "태스크 목록이 바뀌었어요. 다시 시작해 주세요." });
      return;
    }
    session.selected = selected;
    session.expiresAt = Date.now() + 2 * 60_000;
    const confirm = new ButtonBuilder().setCustomId(buildCustomId("task-delete", `confirm-${id}`, projectId))
      .setLabel("삭제 확인").setStyle(ButtonStyle.Danger);
    const cancel = new ButtonBuilder().setCustomId(buildCustomId("task-delete", `cancel-${id}`, projectId))
      .setLabel("취소").setStyle(ButtonStyle.Secondary);
    await interaction.update({ content: `**${escapeMarkdown(selected.title)}** 태스크를 휴지통으로 옮길까요?`,
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(confirm, cancel)] });
    return;
  }
  if (step === "cancel" && interaction.isButton()) {
    endSession(id, key);
    await interaction.update({ content: "삭제를 취소했어요.", components: [] });
    return;
  }
  if (step === "confirm" && interaction.isButton()) {
    const selected = session.selected;
    if (session.databaseId !== project.notionDatabaseId || session.dataSourceId !== project.notionDataSourceId) {
      endSession(id, key);
      await interaction.update({ content: "태스크 보드가 바뀌었어요. 새 패널에서 다시 시작해 주세요.", components: [] });
      return;
    }
    if (!selected || !project.notionDataSourceId) {
      endSession(id, key);
      await interaction.update({ content: "삭제 요청이 올바르지 않아요. 다시 시작해 주세요.", components: [] });
      return;
    }
    const connection = await prisma.notionConnection.findUnique({ where: { guildId: project.guildId } });
    if (!connection) {
      endSession(id, key);
      await interaction.update({ content: "노션 연결을 확인할 수 없어요. 노션 설정에서 다시 연결해 주세요.", components: [] });
      return;
    }
    await interaction.deferUpdate();
    await notion.deleteTask(decrypt(connection.accessToken), selected.id);
    endSession(id, key);
    await interaction.editReply({ content: `**${escapeMarkdown(selected.title)}** 태스크를 삭제했어요.`, components: [] });
  }
});
