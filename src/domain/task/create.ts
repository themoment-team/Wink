import {
  ActionRowBuilder,
  ModalBuilder,
  MessageFlags,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { prisma } from "../../global/db/index.js";
import { buildCustomId, registerHandler } from "../../global/interaction/index.js";
import { decrypt } from "../../global/util/crypto.js";
import { NotionClient } from "../notion/notion.client.js";

const notion = new NotionClient("", "", new URL("https://localhost/"));
const privateReply = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] as [] } } as const;

registerHandler("task-create", async (interaction, action, projectId, project) => {
  if (projectId === null || !project) return;
  if (action === "create" && interaction.isButton()) {
    if (interaction.message.id !== project.panelMessageId.toString()) {
      await interaction.reply({ ...privateReply, content: "현재 패널에서 다시 눌러 주세요." });
      return;
    }
    const title = new TextInputBuilder().setCustomId("title").setLabel("태스크 이름")
      .setStyle(TextInputStyle.Short).setMinLength(1).setMaxLength(200).setRequired(true)
      .setPlaceholder("예: 로그인 화면 만들기");
    const modal = new ModalBuilder().setCustomId(buildCustomId("task-create", "submit", projectId))
      .setTitle("태스크 생성").addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(title));
    await interaction.showModal(modal);
    return;
  }
  if (action !== "submit" || !interaction.isModalSubmit()) return;
  const title = interaction.fields.getTextInputValue("title").replace(/\s+/g, " ").trim();
  if (!title) {
    await interaction.reply({ ...privateReply, content: "태스크 이름을 입력해 주세요." });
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
  await notion.createTask(decrypt(connection.accessToken), project.notionDataSourceId, title);
  await interaction.editReply({ content: `**${title.replace(/[\\*_`~|>]/g, "\\$&")}** 태스크를 만들었어요.` });
});
