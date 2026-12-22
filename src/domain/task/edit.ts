import {
  LabelBuilder,
  ModalBuilder,
  MessageFlags,
  PermissionFlagsBits,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { buildCustomId } from "../../global/interaction/index.js";
import { NotionClient } from "../notion/notion.client.js";
import { registerTaskHandler } from "../notion/notion.errors.js";
import { notionUrl } from "../panel/index.js";
import { taskContext } from "./task.context.js";
import { safeTaskTitle } from "./task.format.js";
import { createTaskSession, endTaskSession, showTaskPage, taskSessionFromAction } from "./task.session.js";
import { changedTeams, selectedTeamNames, teamLabel, teamSummary, teamsNotSavedMessage } from "./task.teams.js";

const notion = new NotionClient("", "", new URL("https://localhost/"));
const privateReply = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] as [] } } as const;

registerTaskHandler("task-edit", async (interaction, action, projectId, project) => {
  if (projectId === null || !project) return;
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    await interaction.reply({ ...privateReply, content: "서버 관리 권한이 필요해요." });
    return;
  }
  if (action === "edit" && interaction.isButton()) {
    if (interaction.message.id !== project.panelMessageId.toString()) {
      await interaction.reply({ ...privateReply, content: "현재 패널에서 다시 눌러 주세요." });
      return;
    }
    if (!project.notionDatabaseId) {
      await interaction.reply({ ...privateReply, content: "먼저 노션을 연결하고 테스크 보드를 설정해 주세요." });
      return;
    }
    await interaction.deferReply(privateReply);
    const context = await taskContext(project);
    if (!context) {
      await interaction.editReply({ content: "노션 연결과 테스크 보드를 확인해 주세요.", components: [] });
      return;
    }
    const page = await notion.tasks(context.token, context.dataSourceId);
    if (!page.tasks.length) {
      await interaction.editReply({ content: "보드에 태스크가 없어요.", components: [] });
      return;
    }
    const session = createTaskSession(
      projectId, interaction.user.id, context.databaseId, context.dataSourceId, page.tasks, page.cursor,
    );
    await showTaskPage(interaction, "task-edit", session, "수정할 태스크를 골라 주세요.", "cancel");
    return;
  }

  const active = taskSessionFromAction(action, projectId, interaction.user.id);
  if (!active) {
    if (interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit()) {
      await interaction.reply({ ...privateReply, content: "이 화면의 요청은 만료됐어요. 패널에서 다시 시작해 주세요." });
    }
    return;
  }
  const { session, key, step } = active;

  if ((step === "next" || step === "prev") && interaction.isButton()) {
    const cursors = [...session.cursors];
    if (step === "next" && session.nextCursor) cursors.push(session.nextCursor);
    if (step === "prev" && cursors.length > 1) cursors.pop();
    await interaction.deferUpdate();
    const context = await taskContext(project);
    if (!context || session.databaseId !== context.databaseId || session.dataSourceId !== context.dataSourceId) {
      endTaskSession(session);
      await interaction.editReply({ content: "태스크 보드가 바뀌었거나 노션 연결을 확인할 수 없어요. 새 패널에서 다시 시작해 주세요.", components: [] });
      return;
    }
    const page = await notion.tasks(context.token, context.dataSourceId, cursors.at(-1));
    session.cursors = cursors;
    session.tasks = new Map(page.tasks.map((task) => [task.id, task]));
    session.nextCursor = page.cursor;
    session.expiresAt = Date.now() + 10 * 60_000;
    await showTaskPage(interaction, "task-edit", session, "수정할 태스크를 골라 주세요.", "cancel");
    return;
  }
  if (step === "cancel" && interaction.isButton()) {
    endTaskSession(session);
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
    session.selectionVersion += 1;
    const title = new TextInputBuilder().setCustomId("title")
      .setStyle(TextInputStyle.Short).setMinLength(1).setMaxLength(200).setRequired(true)
      .setValue(selected.title.slice(0, 200));
    const modal = new ModalBuilder().setCustomId(buildCustomId(
      "task-edit", `submit-${session.id}-${session.pageVersion}-${session.selectionVersion}`, projectId,
    ))
      .setTitle("태스크 수정").addLabelComponents(new LabelBuilder().setLabel("태스크 이름").setTextInputComponent(title));
    if (selected.teams) modal.addLabelComponents(teamLabel(selected.teams));
    await interaction.showModal(modal);
    return;
  }
  if (step === "submit" && interaction.isModalSubmit()) {
    const selected = session.selected;
    const title = interaction.fields.getTextInputValue("title").replace(/\s+/g, " ").trim();
    if (!selected || !title) {
      endTaskSession(session);
      await interaction.reply({ ...privateReply, content: "수정 요청이 올바르지 않아요. 다시 시작해 주세요." });
      return;
    }
    const teams = selected.teams ? changedTeams(selected.teams, selectedTeamNames(interaction)) : undefined;
    await interaction.deferReply(privateReply);
    const context = await taskContext(project);
    if (!context || session.databaseId !== context.databaseId || session.dataSourceId !== context.dataSourceId) {
      endTaskSession(session);
      await interaction.editReply({ content: "태스크 보드가 바뀌었거나 노션 연결을 확인할 수 없어요. 새 패널에서 다시 시작해 주세요." });
      return;
    }
    const { teamsSaved } = await notion.updateTask(context.token, context.dataSourceId, selected.id, title, teams);
    endTaskSession(session);
    const lines = [`**${safeTaskTitle(title)}** 태스크를 수정했어요.`, `[노션에서 열기](<${notionUrl(context.databaseId)}>)`];
    if (teams) lines.push(teamsSaved ? teamSummary(teams) : teamsNotSavedMessage);
    await interaction.editReply({ content: lines.join("\n") });
  }
});
