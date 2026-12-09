import {
  ActionRowBuilder,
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
const sessions = new Map<string, { tasks: Map<string, { id: string; title: string }>; expiresAt: number }>();
const sessionKey = (projectId: number, userId: string) => `${projectId}:${userId}`;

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
    const tasks = await notion.tasks(decrypt(connection.accessToken), project.notionDataSourceId);
    if (!tasks.length) {
      await interaction.editReply({ content: "보드에 태스크가 없어요.", components: [] });
      return;
    }
    sessions.set(sessionKey(projectId, interaction.user.id), {
      tasks: new Map(tasks.map((task) => [task.id, task])), expiresAt: Date.now() + 10 * 60_000,
    });
    const menu = new StringSelectMenuBuilder().setCustomId(buildCustomId("task-edit", "select", projectId))
      .setPlaceholder("수정할 태스크 선택")
      .addOptions(tasks.map(({ id, title }) => ({ label: title.slice(0, 100), value: id })));
    await interaction.editReply({ content: "수정할 태스크를 골라 주세요.",
      components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)] });
    return;
  }

  const key = sessionKey(projectId, interaction.user.id);
  const session = sessions.get(key);
  if (!session || session.expiresAt <= Date.now()) {
    sessions.delete(key);
    if (interaction.isStringSelectMenu() || interaction.isModalSubmit()) {
      await interaction.reply({ ...privateReply, content: "요청이 만료됐어요. 패널에서 다시 시작해 주세요." });
    }
    return;
  }
  if (action === "select" && interaction.isStringSelectMenu()) {
    const selected = session.tasks.get(interaction.values[0] ?? "");
    if (!selected) {
      await interaction.reply({ ...privateReply, content: "태스크 목록이 바뀌었어요. 다시 시작해 주세요." });
      return;
    }
    const title = new TextInputBuilder().setCustomId("title").setLabel("태스크 이름")
      .setStyle(TextInputStyle.Short).setMinLength(1).setMaxLength(200).setRequired(true)
      .setValue(selected.title.slice(0, 200));
    const modal = new ModalBuilder().setCustomId(buildCustomId("task-edit", "submit", projectId))
      .setTitle("태스크 수정").addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(title));
    session.tasks = new Map([[selected.id, selected]]);
    await interaction.showModal(modal);
    return;
  }
  if (action === "submit" && interaction.isModalSubmit()) {
    const selected = session.tasks.values().next().value as { id: string; title: string } | undefined;
    const title = interaction.fields.getTextInputValue("title").replace(/\s+/g, " ").trim();
    if (!selected || !title || !project.notionDataSourceId) {
      await interaction.reply({ ...privateReply, content: "수정 요청이 올바르지 않아요. 다시 시작해 주세요." });
      return;
    }
    const connection = await prisma.notionConnection.findUnique({ where: { guildId: project.guildId } });
    if (!connection) {
      await interaction.reply({ ...privateReply, content: "노션 연결을 확인할 수 없어요. 노션 설정에서 다시 연결해 주세요." });
      return;
    }
    await interaction.deferReply(privateReply);
    await notion.updateTask(decrypt(connection.accessToken), selected.id, title);
    sessions.delete(key);
    await interaction.editReply({ content: `태스크 이름을 **${escapeMarkdown(title)}**(으)로 바꿨어요.` });
  }
});
