import { randomUUID } from "node:crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  MessageFlags,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  escapeMarkdown,
} from "discord.js";
import { prisma } from "../../global/db/index.js";
import { buildCustomId, registerHandler } from "../../global/interaction/index.js";
import { decrypt } from "../../global/util/crypto.js";
import { NotionClient } from "../notion/notion.client.js";

const notion = new NotionClient("", "", new URL("https://localhost/"));
const privateReply = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] as [] } } as const;
type TaskSession = {
  userId: string;
  databaseId: string | null;
  dataSourceId: string | null;
  tasks: Map<string, { id: string; title: string }>;
  cursors: (string | undefined)[];
  nextCursor: string | null;
  pageVersion: number;
  selected?: { id: string; title: string };
  expiresAt: number;
};
const sessions = new Map<string, TaskSession>();
const activeSessions = new Map<string, string>();
const sessionKey = (projectId: number, userId: string) => `${projectId}:${userId}`;

function createSession(
  projectId: number,
  userId: string,
  databaseId: string | null,
  dataSourceId: string | null,
  tasks: { id: string; title: string }[],
  nextCursor: string | null,
): string {
  const key = sessionKey(projectId, userId);
  const previous = activeSessions.get(key);
  if (previous) sessions.delete(previous);
  const id = randomUUID().replaceAll("-", "");
  activeSessions.set(key, id);
  sessions.set(id, {
    userId,
    databaseId,
    dataSourceId,
    tasks: new Map(tasks.map((task) => [task.id, task])),
    cursors: [undefined],
    nextCursor,
    pageVersion: 0,
    expiresAt: Date.now() + 10 * 60_000,
  });
  return id;
}

function sessionFromAction(action: string, projectId: number, userId: string) {
  const [step, id, rawVersion] = action.split("-");
  if (!step || !id) return null;
  const key = sessionKey(projectId, userId);
  const session = sessions.get(id);
  if (!session || session.userId !== userId || session.expiresAt <= Date.now() || activeSessions.get(key) !== id) {
    sessions.delete(id);
    if (activeSessions.get(key) === id) activeSessions.delete(key);
    return null;
  }
  if (rawVersion !== undefined && Number(rawVersion) !== session.pageVersion) return null;
  return { id, key, session, step };
}

function endSession(id: string, key: string): void {
  sessions.delete(id);
  if (activeSessions.get(key) === id) activeSessions.delete(key);
}

async function showTaskPage(
  interaction: import("discord.js").MessageComponentInteraction,
  projectId: number,
  id: string,
  session: TaskSession,
  tasks: { id: string; title: string }[],
  nextCursor: string | null,
): Promise<void> {
  session.tasks = new Map(tasks.map((task) => [task.id, task]));
  session.nextCursor = nextCursor;
  session.pageVersion += 1;
  const menu = new StringSelectMenuBuilder().setCustomId(buildCustomId("task-edit", `select-${id}-${session.pageVersion}`, projectId))
    .setPlaceholder("수정할 태스크 선택")
    .addOptions(tasks.map(({ id: pageId, title }) => ({ label: title.slice(0, 100), value: pageId })));
  const rows: (ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>)[] = [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
  ];
  const navigation: ButtonBuilder[] = [];
  if (session.cursors.length > 1) {
    navigation.push(new ButtonBuilder().setCustomId(buildCustomId("task-edit", `prev-${id}-${session.pageVersion}`, projectId))
      .setLabel("이전").setStyle(ButtonStyle.Secondary));
  }
  if (session.nextCursor) {
    navigation.push(new ButtonBuilder().setCustomId(buildCustomId("task-edit", `next-${id}-${session.pageVersion}`, projectId))
      .setLabel("다음").setStyle(ButtonStyle.Secondary));
  }
  navigation.push(new ButtonBuilder().setCustomId(buildCustomId("task-edit", `cancel-${id}-${session.pageVersion}`, projectId))
    .setLabel("취소").setStyle(ButtonStyle.Secondary));
  rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(navigation));
  await interaction.editReply({ content: `수정할 태스크를 골라 주세요. (${session.cursors.length}페이지)`, components: rows });
}

registerHandler("task-edit", async (interaction, action, projectId, project) => {
  if (projectId === null || !project) return;
  if (action === "edit" && interaction.isButton()) {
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
    const page = await notion.tasks(decrypt(connection.accessToken), project.notionDataSourceId);
    if (!page.tasks.length) {
      await interaction.editReply({ content: "보드에 태스크가 없어요.", components: [] });
      return;
    }
    const sessionId = createSession(
      projectId, interaction.user.id, project.notionDatabaseId, project.notionDataSourceId, page.tasks, page.cursor,
    );
    const session = sessions.get(sessionId)!;
    await showTaskPage(interaction, projectId, sessionId, session, page.tasks, page.cursor);
    return;
  }

  const active = sessionFromAction(action, projectId, interaction.user.id);
  if (!active) {
    if (interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit()) {
      await interaction.reply({ ...privateReply, content: "이 화면의 요청은 만료됐어요. 패널에서 다시 시작해 주세요." });
    }
    return;
  }
  const { id, key, session, step } = active;

  if ((step === "next" || step === "prev") && interaction.isButton()) {
    if (session.databaseId !== project.notionDatabaseId || session.dataSourceId !== project.notionDataSourceId) {
      endSession(id, key);
      await interaction.update({ content: "태스크 보드가 바뀌었어요. 새 패널에서 다시 시작해 주세요.", components: [] });
      return;
    }
    if (step === "next" && session.nextCursor) session.cursors.push(session.nextCursor);
    if (step === "prev" && session.cursors.length > 1) session.cursors.pop();
    const connection = await prisma.notionConnection.findUnique({ where: { guildId: project.guildId } });
    if (!connection || !project.notionDataSourceId) {
      endSession(id, key);
      await interaction.update({ content: "노션 연결을 확인할 수 없어요. 노션 설정에서 다시 연결해 주세요.", components: [] });
      return;
    }
    await interaction.deferUpdate();
    const page = await notion.tasks(decrypt(connection.accessToken), project.notionDataSourceId, session.cursors.at(-1));
    session.expiresAt = Date.now() + 10 * 60_000;
    await showTaskPage(interaction, projectId, id, session, page.tasks, page.cursor);
    return;
  }
  if (step === "cancel" && interaction.isButton()) {
    endSession(id, key);
    await interaction.update({ content: "태스크 수정을 취소했어요.", components: [] });
    return;
  }

  if (step === "select" && interaction.isStringSelectMenu()) {
    const selected = session.tasks.get(interaction.values[0] ?? "");
    if (!selected) {
      await interaction.reply({ ...privateReply, content: "태스크 목록이 바뀌었어요. 다시 시작해 주세요." });
      return;
    }
    session.selected = selected;
    session.pageVersion += 1;
    const title = new TextInputBuilder().setCustomId("title").setLabel("태스크 이름")
      .setStyle(TextInputStyle.Short).setMinLength(1).setMaxLength(200).setRequired(true)
      .setValue(selected.title.slice(0, 200));
    const modal = new ModalBuilder().setCustomId(buildCustomId("task-edit", `submit-${id}-${session.pageVersion}`, projectId))
      .setTitle("태스크 수정").addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(title));
    await interaction.showModal(modal);
    return;
  }
  if (step === "submit" && interaction.isModalSubmit()) {
    const selected = session.selected;
    const title = interaction.fields.getTextInputValue("title").replace(/\s+/g, " ").trim();
    if (session.databaseId !== project.notionDatabaseId || session.dataSourceId !== project.notionDataSourceId) {
      endSession(id, key);
      await interaction.reply({ ...privateReply, content: "태스크 보드가 바뀌었어요. 새 패널에서 다시 시작해 주세요." });
      return;
    }
    if (!selected || !title || !project.notionDataSourceId) {
      endSession(id, key);
      await interaction.reply({ ...privateReply, content: "수정 요청이 올바르지 않아요. 다시 시작해 주세요." });
      return;
    }
    const connection = await prisma.notionConnection.findUnique({ where: { guildId: project.guildId } });
    if (!connection) {
      endSession(id, key);
      await interaction.reply({ ...privateReply, content: "노션 연결을 확인할 수 없어요. 노션 설정에서 다시 연결해 주세요." });
      return;
    }
    await interaction.deferReply(privateReply);
    await notion.updateTask(decrypt(connection.accessToken), selected.id, title);
    endSession(id, key);
    await interaction.editReply({ content: `태스크 이름을 **${escapeMarkdown(title)}**(으)로 바꿨어요.` });
  }
});
