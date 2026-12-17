import {
  ActionRowBuilder,
  ModalBuilder,
  MessageFlags,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { buildCustomId } from "../../global/interaction/index.js";
import { NotionClient } from "../notion/notion.client.js";
import { registerTaskHandler } from "../notion/notion.errors.js";
import { taskContext } from "./task.context.js";
import { safeTaskTitle } from "./task.format.js";

const notion = new NotionClient("", "", new URL("https://localhost/"));
const privateReply = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] as [] } } as const;

registerTaskHandler("task-create", async (interaction, action, projectId, project) => {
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
  await interaction.deferReply(privateReply);
  const context = await taskContext(project);
  if (!context) {
    await interaction.editReply({ content: "노션 연결과 테스크 보드를 확인해 주세요." });
    return;
  }
  await notion.createTask(context.token, context.dataSourceId, title);
  await interaction.editReply({ content: `**${safeTaskTitle(title)}** 태스크를 만들었어요.` });
});
