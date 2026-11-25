import { randomUUID } from "node:crypto";
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, Events, MessageFlags, PermissionFlagsBits,
  StringSelectMenuBuilder, escapeMarkdown,
} from "discord.js";
import type { Client, InteractionEditReplyOptions, Message, MessageComponentInteraction } from "discord.js";
import type { NotionSetup } from "./notion-setup.js";
import { notionPanelButtons, refreshNotionPanel } from "./notion-panel.js";

const prefix = "wink:notion:";
const lifetime = 10 * 60_000;
const privateReply = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] as [] } } as const;
const expired = "연결 요청이 만료되었거나 변경되었어요. 패널에서 다시 시작해 주세요.";
const missingPage = "찾는 페이지가 없나요? Notion의 페이지 메뉴에서 연결에 태스크 봇을 추가한 뒤 목록을 새로고침해 주세요.";

type Session = {
  actor: string;
  project: string;
  panel: Message;
  expires: number;
  changing: boolean;
  cursors: (string | undefined)[];
  next: string | null;
  busy: boolean;
  candidate?: { id: string; confirmation: string };
};

type DisconnectPrompt = Pick<Session, "actor" | "project" | "panel" | "expires"> & { revision: string };

function button(id: string, label: string, style = ButtonStyle.Secondary) {
  return new ButtonBuilder().setCustomId(prefix + id).setLabel(label).setStyle(style);
}

function buttons(...items: ButtonBuilder[]) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(items);
}

function displayTitle(title: string | null) {
  return escapeMarkdown((title || "제목 없음").replace(/\s+/g, " ").slice(0, 160));
}

function clearExpired<T extends { expires: number }>(entries: Map<string, T>) {
  for (const [key, entry] of entries) {
    if (entry.expires <= Date.now()) entries.delete(key);
  }
}

export function registerNotionInteractions(
  client: Client,
  setup: NotionSetup,
  refreshPanel: (message: Message, connected: boolean, projectId: string) => Promise<void> = refreshNotionPanel,
) {
  const sessions = new Map<string, Session>();
  const disconnectPrompts = new Map<string, DisconnectPrompt>();
  const panelUpdates = new Map<string, Promise<void>>();

  async function updatePanel(message: Message, project: string) {
    const previous = panelUpdates.get(message.id) ?? Promise.resolve();
    const update = previous.then(async () => {
      await refreshPanel(message, !!await setup.connection(project), project);
    }).catch((error: unknown) => {
      console.error("공용 패널의 노션 상태를 갱신하지 못했습니다.", error instanceof Error ? error.name : "");
    });
    panelUpdates.set(message.id, update);
    try {
      await update;
    } finally {
      if (panelUpdates.get(message.id) === update) panelUpdates.delete(message.id);
    }
  }

  async function pageMenu(
    flowId: string, session: Session, cursors: Session["cursors"],
  ): Promise<InteractionEditReplyOptions | null> {
    const result = await setup.pages(session.project, flowId, cursors.at(-1));
    if (!result) return null;
    const components: (ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>)[] = [];
    if (result.pages.length) {
      const menu = new StringSelectMenuBuilder().setCustomId(prefix + "pick:" + flowId)
        .setPlaceholder("템플릿을 만들 페이지를 고르세요")
        .addOptions(result.pages.map((page) => {
          const description = page.parentTitle?.replace(/\s+/g, " ").trim().slice(0, 100);
          return {
            label: page.title.replace(/\s+/g, " ").trim().slice(0, 100) || "제목 없음",
            value: page.id,
            ...(description ? { description } : {}),
          };
        }));
      components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu));
    }
    const navigation: ButtonBuilder[] = [];
    if (cursors.length > 1) navigation.push(button("prev:" + flowId, "이전 페이지"));
    if (result.cursor) navigation.push(button("next:" + flowId, "다음 페이지"));
    navigation.push(button("pages:" + flowId, "목록 새로고침"), button("cancel-setup:" + flowId, "취소"));
    components.push(buttons(...navigation));
    session.cursors = cursors;
    session.next = result.cursor;
    delete session.candidate;
    return {
      content: `✓ 노션 워크스페이스 **${displayTitle(result.workspaceName)}**에서 인증했어요. ` +
        (result.pages.length ? "태스크 표를 만들 페이지를 골라 주세요." : "선택할 수 있는 페이지가 없어요.") +
        `\n${missingPage}`,
      components,
      allowedMentions: { parse: [] },
    };
  }

  async function begin(interaction: MessageComponentInteraction, project: string) {
    await interaction.deferReply(privateReply);
    const connection = await setup.connection(project);
    const flow = await setup.begin(interaction.guildId!, interaction.channelId, connection?.revision ?? null, async (flowId) => {
      const session = sessions.get(flowId);
      if (!session) return;
      session.expires = Date.now() + lifetime;
      if (session.busy) return;
      session.busy = true;
      try {
        const menu = await pageMenu(flowId, session, [undefined]);
        if (menu) await interaction.editReply(menu);
      } finally {
        session.busy = false;
      }
    });
    if (!flow) {
      await interaction.editReply("연결을 처리 중이에요. 잠시 후 다시 시도해 주세요.");
      return;
    }
    clearExpired(sessions);
    sessions.set(flow.flowId, {
      actor: interaction.user.id, project, panel: interaction.message, expires: Date.now() + lifetime,
      changing: !!connection, cursors: [undefined], next: null, busy: false,
    });
    const link = new ButtonBuilder().setURL(flow.url.href).setLabel("노션에서 허용하기").setStyle(ButtonStyle.Link);
    await interaction.editReply({
      content: "아래 버튼을 눌러 노션에서 연결을 허용해 주세요. 링크는 10분 동안 쓸 수 있어요.",
      components: [buttons(link, button("pages:" + flow.flowId, "페이지 목록"))],
    });
  }

  async function promptDisconnect(interaction: MessageComponentInteraction, project: string) {
    await interaction.deferReply(privateReply);
    const connection = await setup.connection(project);
    if (!connection) {
      await interaction.editReply("이 프로젝트에 연결된 Notion 페이지가 없어요.");
      return;
    }
    clearExpired(disconnectPrompts);
    const id = randomUUID();
    disconnectPrompts.set(id, {
      project, actor: interaction.user.id, panel: interaction.message, revision: connection.revision,
      expires: Date.now() + 5 * 60_000,
    });
    await interaction.editReply({
      content: `**이 채널의 Notion 연결을 해제할까요?**\n이 채널에서 **${displayTitle(connection.project.notionPageTitle)}** 연결을 끊어요. 기존 Notion 페이지와 테스크는 그대로 남아요.`,
      components: [buttons(button("confirm-disconnect:" + id, "연결 해제", ButtonStyle.Danger), button("cancel-disconnect:" + id, "취소"))],
      allowedMentions: { parse: [] },
    });
  }

  async function finish(interaction: MessageComponentInteraction, flowId: string, session: Session, pageId: string) {
    const result = await setup.finish(session.project, flowId, pageId);
    if (!result) {
      await interaction.editReply({ content: expired, components: [] });
      return;
    }
    sessions.delete(flowId);
    try {
      await interaction.editReply({
        content: `✓ **${displayTitle(result.pageTitle)}** 페이지 안에 태스크 표를 만들었어요.`,
        components: [buttons(new ButtonBuilder().setStyle(ButtonStyle.Link)
          .setLabel("노션에서 보기").setURL(result.templateUrl))],
        allowedMentions: { parse: [] },
      });
    } finally {
      await updatePanel(session.panel, session.project);
    }
  }

  client.on(Events.InteractionCreate, async (interaction) => {
    if ((!interaction.isButton() && !interaction.isStringSelectMenu()) ||
        !interaction.inGuild() || !interaction.customId.startsWith(prefix)) return;
    const [action, id, confirmation] = interaction.customId.slice(prefix.length).split(":");
    const project = `${interaction.guildId}:${interaction.channelId}`;
    try {
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
        await interaction.reply({ ...privateReply, content: "서버 관리 권한이 필요해요." });
        return;
      }
      if (interaction.isButton() && interaction.customId === notionPanelButtons.connect) {
        await begin(interaction, project);
        return;
      }
      if (interaction.isButton() && interaction.customId === notionPanelButtons.disconnect) {
        await promptDisconnect(interaction, project);
        return;
      }
      const actor = interaction.user.id;
      if (action === "confirm-disconnect" || action === "cancel-disconnect") {
        const prompt = id ? disconnectPrompts.get(id) : undefined;
        if (!id || !prompt || prompt.actor !== actor || prompt.project !== project || prompt.expires <= Date.now()) {
          await interaction.reply({ ...privateReply, content: "해제 확인이 만료되었어요. 패널에서 다시 시작해 주세요." });
          return;
        }
        disconnectPrompts.delete(id);
        await interaction.deferUpdate();
        if (action === "cancel-disconnect") {
          await interaction.editReply({ content: "연결 해제를 취소했어요.", components: [] });
          return;
        }
        const removed = await setup.disconnect(project, prompt.revision);
        try {
          await interaction.editReply({
            content: removed ? "이 채널의 Notion 연결을 해제했어요." : "현재 연결을 확인하고 다시 시도해 주세요.",
            components: [],
          });
        } finally {
          if (removed) await updatePanel(prompt.panel, prompt.project);
        }
        return;
      }

      const session = id ? sessions.get(id) : undefined;
      if (!id || !session || session.actor !== actor || session.project !== project || session.expires <= Date.now()) {
        await interaction.reply({ ...privateReply, content: expired });
        return;
      }
      if (session.busy) {
        await interaction.reply({ ...privateReply, content: "앞선 요청을 처리 중이에요. 잠시 후 다시 시도해 주세요." });
        return;
      }
      session.busy = true;
      try {
        await interaction.deferUpdate();
        if (action === "pages" || action === "prev" || action === "next") {
          const cursors = action === "next" && session.next ? [...session.cursors, session.next] :
            action === "prev" && session.cursors.length > 1 ? session.cursors.slice(0, -1) :
            action === "pages" ? [undefined] : session.cursors;
          const menu = await pageMenu(id, session, cursors);
          if (menu) await interaction.editReply(menu);
          else await interaction.followUp({ ...privateReply, content: "Notion에서 연결을 허용한 뒤 다시 눌러 주세요." });
        } else if (action === "pick" && interaction.isStringSelectMenu()) {
          const pageId = interaction.values[0];
          const selected = pageId ? await setup.selectPage(project, id, pageId) : null;
          if (!pageId || !selected) {
            await interaction.editReply({ content: expired, components: [] });
          } else if (session.changing) {
            const approval = randomUUID();
            session.candidate = { id: pageId, confirmation: approval };
            await interaction.editReply({
              content: `**Notion 연결을 변경할까요?**\n현재 연결은 **${displayTitle(selected.currentPageTitle)}**, 새 연결은 **${displayTitle(selected.pageTitle)}**이에요. 새 페이지에 DG 태스크 양식이 준비되면 이 채널의 연결이 바뀌어요.`,
              components: [buttons(button(`apply:${id}:${approval}`, "변경하기", ButtonStyle.Primary), button("cancel-setup:" + id, "취소"))],
              allowedMentions: { parse: [] },
            });
          } else {
            await finish(interaction, id, session, pageId);
          }
        } else if (action === "apply" && interaction.isButton() && session.candidate &&
                   confirmation === session.candidate.confirmation) {
          await finish(interaction, id, session, session.candidate.id);
        } else if (action === "cancel-setup" && interaction.isButton()) {
          await setup.cancel(project, id);
          sessions.delete(id);
          await interaction.editReply({ content: session.changing ? "연결 변경을 취소했어요." : "연결 설정을 취소했어요.", components: [] });
        }
      } finally {
        session.busy = false;
      }
    } catch (error) {
      console.error("Notion 패널 요청을 처리하지 못했습니다.", error instanceof Error ? error.name : "");
      const feedback = { ...privateReply, content: "요청을 처리하지 못했어요. 다시 시도해 주세요." };
      if (!interaction.deferred && !interaction.replied) {
        await interaction.reply(feedback).catch(() => {});
      } else if (action === "connect" || action === "disconnect") {
        await interaction.editReply({ content: feedback.content, components: [] }).catch(() => {});
      } else {
        await interaction.followUp(feedback).catch(() => {});
      }
    }
  });
}
