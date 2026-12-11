import { randomUUID } from "node:crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  escapeMarkdown,
  type ButtonInteraction,
  type MessageComponentInteraction,
} from "discord.js";
import { config, notionCallbackPath } from "../../global/config/index.js";
import { prisma } from "../../global/db/index.js";
import { buildCustomId, registerHandler } from "../../global/interaction/index.js";
import { consumeState, createState, registerRoute, sendResultPage } from "../../global/oauth/index.js";
import { decrypt, encrypt } from "../../global/util/crypto.js";
import { toBigIntId } from "../../global/util/discordId.js";
import type { Project } from "../../generated/prisma/client.js";
import { refreshPanel } from "../panel/index.js";
import { NotionApiError, NotionClient, UnidentifiedTaskBoardError } from "./notion.client.js";
import {
  getProjectNotionConnection,
  projectNotionSnapshot,
  saveProjectNotionConnection,
  type WorkspaceConnection,
} from "./notion.connection.js";

const sessionLifetime = 10 * 60_000;
const expired = "노션 연결 요청이 만료됐어요. 패널에서 다시 시작해 주세요.";
const connectionChanged = "노션 연결 상태가 바뀌었어요. 패널에서 다시 시작해 주세요.";
const retry = "노션 요청을 처리하지 못했어요. 다시 시도해 주세요.";
const privateReply = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] as [] } } as const;
const disconnectedBoard = { notionPageId: null, notionDatabaseId: null, notionDataSourceId: null };

function setupFailure(error: unknown, stage: string): string {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const sqliteLock = /\b(?:SQLITE_(?:BUSY|LOCKED)(?:_\w+)?|database(?: table)? is locked)\b/i;
  if (code === "P2034" || code === "P1008" ||
      (code === "P2010" && error instanceof Error && sqliteLock.test(error.message)) ||
      (typeof code === "string" && sqliteLock.test(code))) {
    console.warn(`[notion] ${stage}: database write conflict (${code})`);
    return "데이터베이스가 다른 요청을 처리 중이에요. 잠시 후 패널에서 다시 시도해 주세요.";
  }
  if (code === "P2022" || code === "P2021") {
    console.warn(`[notion] ${stage}: database schema ${code}`);
    return "Wink 데이터베이스 업데이트가 필요해요. 봇 운영자에게 알려 주세요.";
  }
  if (error instanceof NotionApiError) {
    console.warn(`[notion] ${stage}: Notion API ${error.status}${error.code ? ` (${error.code})` : ""}`);
    if (error.status === 401) return "노션 인증이 만료됐어요. 패널에서 연결을 다시 시작해 주세요.";
    if (error.status === 403 || error.status === 404) return "Wink가 노션 페이지나 데이터베이스를 열 수 없어요. Notion에서 접근 권한을 확인해 주세요.";
    if (error.status === 429) return "노션 요청이 많아요. 잠시 후 다시 시도해 주세요.";
    if (error.code === "invalid_request_url" || error.code === "missing_version") return "Wink의 노션 API 설정을 확인해 주세요.";
  } else {
    console.warn(`[notion] ${stage}: ${error instanceof Error ? error.name : "unknown error"}`);
  }
  return retry;
}

interface SetupSession {
  id: string;
  interaction: ButtonInteraction;
  project: Project;
  client: NotionClient | undefined;
  expiresAt: number;
  state?: string;
  connection?: WorkspaceConnection;
  authorizationConnection?: WorkspaceConnection | null;
  cursors: (string | undefined)[];
  next: string | null;
  pages: Map<string, string>;
  pagePath: { id: string; title: string }[];
  newBoardConfirmation?: string;
  confirmingDisconnect?: boolean;
  workspaceChange?: {
    previous: WorkspaceConnection;
    confirmedPageId?: string;
  };
  busy: boolean;
  authorizing?: boolean;
}

const sessions = new Map<number, SetupSession>();

function activeSession(projectId: number): SetupSession | undefined {
  const session = sessions.get(projectId);
  if (session && (session.busy || session.authorizing || session.expiresAt > Date.now())) return session;
  sessions.delete(projectId);
}

setInterval(() => {
  for (const projectId of sessions.keys()) activeSession(projectId);
}, 60_000).unref();

function notionClient(): NotionClient | undefined {
  const settings = config.NOTION_OAUTH;
  if (!settings) return;
  return new NotionClient(settings.clientId, settings.clientSecret, new URL(settings.redirectUri));
}

function setupId(session: SetupSession, action: string): string {
  return buildCustomId("notion", `${action}-${session.id}`, session.project.id);
}

function setupButton(session: SetupSession, action: string, label: string): ButtonBuilder {
  return new ButtonBuilder().setCustomId(setupId(session, action)).setLabel(label).setStyle(ButtonStyle.Secondary);
}

function usePageAction(pageId: string, confirmNewBoard = false): string {
  return `${confirmNewBoard ? "newBoard" : "usePage"}${pageId.replaceAll("-", "")}`;
}

function buttonRow(...buttons: ButtonBuilder[]): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
}

function displayTitle(title: string, maxLength: number): string {
  return title.replace(/\s+/g, " ").trim().slice(0, maxLength) || "제목 없음";
}

async function requestAuthorization(interaction: MessageComponentInteraction, session: SetupSession, reauthorize: boolean) {
  if (!session.client) return;
  const interruptedChange = reauthorize && session.workspaceChange !== undefined;
  if (interruptedChange) delete session.workspaceChange;
  session.authorizationConnection = session.workspaceChange?.previous ?? await getProjectNotionConnection(session.project.id);
  session.state = await createState("notion", session.project.guildId.toString(), interaction.user.id);
  const link = new ButtonBuilder().setStyle(ButtonStyle.Link)
    .setLabel("노션에서 허용하기").setURL(session.client.authorizationUrl(session.state).href);
  await interaction.editReply({
    content: interruptedChange
      ? "새 워크스페이스의 인증이 만료돼 변경을 중단했어요. 현재 연결된 워크스페이스를 다시 인증하거나 패널에서 변경을 다시 시작해 주세요."
      : session.workspaceChange
      ? "노션에서 새 워크스페이스를 선택하고 Wink가 사용할 페이지를 허용해 주세요."
      : reauthorize
      ? "현재 연결된 노션 워크스페이스를 다시 인증해 주세요."
      : "아래 버튼을 눌러 노션에서 연결을 허용해 주세요.",
    components: [buttonRow(link, setupButton(session, "cancel", "취소"))],
  });
  delete session.connection;
  delete session.newBoardConfirmation;
  if (session.workspaceChange) delete session.workspaceChange.confirmedPageId;
  session.pagePath = [];
  session.pages.clear();
}

async function showPages(
  interaction: MessageComponentInteraction,
  session: SetupSession,
  cursors: SetupSession["cursors"],
  pagePath = session.pagePath,
): Promise<void> {
  const connection = session.connection;
  if (!session.client || !connection) {
    await interaction.followUp({ ...privateReply, content: "노션에서 연결을 허용한 뒤 다시 눌러 주세요." });
    return;
  }
  const token = decrypt(connection.accessToken);
  const currentPage = pagePath.at(-1);
  let result;
  try {
    result = currentPage
      ? await session.client.childPages(token, currentPage.id, cursors.at(-1))
      : await session.client.pages(token, cursors.at(-1));
  } catch (error) {
    if (!(error instanceof NotionApiError) || error.status !== 401) throw error;
    await requestAuthorization(interaction, session, true);
    return;
  }
  const changing = session.project.notionDatabaseId !== null;
  const components: (ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>)[] = [];
  if (result.pages.length) {
    const menu = new StringSelectMenuBuilder()
      .setCustomId(setupId(session, "pick"))
      .setPlaceholder(currentPage ? "하위 페이지 선택" : "Notion 페이지 선택")
      .addOptions(result.pages.map((page) => ({
        label: displayTitle(page.title, 100),
        value: page.id,
        ...(page.parentTitle ? { description: displayTitle(page.parentTitle, 100) } : {}),
      })));
    components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu));
  }
  if (currentPage) {
    components.push(buttonRow(
      setupButton(session, usePageAction(currentPage.id), changing ? "이 페이지로 변경" : "이 페이지에 보드 만들기")
        .setStyle(ButtonStyle.Primary),
      setupButton(session, "up", "상위 목록"),
    ));
  }
  const navigation: ButtonBuilder[] = [];
  if (cursors.length > 1) navigation.push(setupButton(session, "prev", "이전 목록"));
  if (result.cursor) navigation.push(setupButton(session, "next", "다음 목록"));
  if (!result.pages.length && !result.cursor) navigation.push(setupButton(session, "pages", "목록 새로고침"));
  if (!currentPage && !changing && !session.workspaceChange) {
    navigation.push(setupButton(session, "changeWorkspace", "워크스페이스 변경"));
  }
  navigation.push(setupButton(session, "cancel", "취소"));
  components.push(buttonRow(...navigation));

  const location = currentPage
    ? pagePath.map(({ title }) => escapeMarkdown(displayTitle(title, 65))).join(" › ")
    : escapeMarkdown(displayTitle(connection.workspaceName, 120));
  const heading = changing ? "연결할 페이지를 고르세요" : "테스크 보드를 만들 페이지를 고르세요";
  const hint = currentPage
    ? changing ? "페이지를 바꿔도 기존 보드와 태스크는 남아요." : "여기에 만들거나 하위 페이지를 더 찾아볼 수 있어요."
    : "메뉴에서 페이지를 열고 저장 위치를 확인하세요.";
  const emptyHint = result.cursor ? "\n이 목록에 선택할 페이지가 없어요. 다음 목록을 확인하세요."
    : currentPage ? "\n이 목록에 하위 페이지가 없어요." : "\n목록이 비어 있으면 Notion에서 페이지에 Wink를 연결한 뒤 새로고침하세요.";
  await interaction.editReply({
    content: `**${heading}**\n📍 ${location.length > 500 ? `…${location.slice(-500)}` : location}\n${hint}` +
      (result.pages.length ? "" : emptyHint),
    components,
    allowedMentions: { parse: [] },
  });
  session.cursors = cursors;
  delete session.newBoardConfirmation;
  if (session.workspaceChange) delete session.workspaceChange.confirmedPageId;
  session.pagePath = pagePath;
  session.next = result.cursor;
  session.pages = new Map(result.pages.map((page) => [page.id, page.title]));
}

async function startSetup(interaction: ButtonInteraction, project: Project, settings: boolean): Promise<void> {
  if (interaction.message.id !== project.panelMessageId.toString()) {
    await interaction.reply({ ...privateReply, content: "현재 패널에서 노션 연결 상태를 확인해 주세요." });
    return;
  }
  if (settings !== (project.notionDatabaseId !== null)) {
    await interaction.deferReply(privateReply);
    const refreshed = await refreshPanel(interaction.client, project.id);
    await interaction.editReply(refreshed ? "갱신된 패널에서 다시 눌러 주세요." : "현재 패널을 갱신하지 못했어요.");
    return;
  }
  const client = notionClient();
  if (!client && !settings) {
    await interaction.reply({ ...privateReply, content: "Wink 서버에 노션 OAuth 설정이 필요해요." });
    return;
  }
  const previousSession = activeSession(project.id);
  if (previousSession?.busy || previousSession?.authorizing) {
    await interaction.reply({ ...privateReply, content: "앞선 요청을 처리 중이에요. 잠시 후 다시 시도해 주세요." });
    return;
  }

  const session: SetupSession = {
    id: randomUUID(), interaction, project, client, expiresAt: Date.now() + sessionLifetime,
    cursors: [undefined], next: null, pages: new Map(), pagePath: [], busy: true,
  };
  // Discord에서 비공개 메시지를 닫아도 세션은 남으므로 대기 중인 세션을 새 요청으로 교체한다.
  sessions.set(project.id, session);
  try {
    await interaction.deferReply(privateReply);
    if (settings || !client) {
      await interaction.editReply({
        content: "이 채널의 노션 페이지와 워크스페이스를 설정할 수 있어요.",
        components: [buttonRow(
          setupButton(session, "change", "페이지 변경"),
          ...(client ? [
            setupButton(session, "reauthorize", "노션 다시 인증"),
            setupButton(session, "changeWorkspace", "워크스페이스 변경"),
          ] : []),
          setupButton(session, "disconnect", "연결 해제"),
          setupButton(session, "cancel", "취소"),
        )],
      });
      return;
    }
    const connection = await getProjectNotionConnection(project.id);
    if (connection) {
      session.connection = connection;
      await showPages(interaction, session, [undefined], []);
      return;
    }

    await requestAuthorization(interaction, session, false);
  } catch (error) {
    sessions.delete(project.id);
    if (!interaction.deferred) throw error;
    await interaction.editReply({ content: setupFailure(error, "setup"), components: [] });
  } finally {
    session.busy = false;
  }
}

async function confirmWorkspaceChange(interaction: ButtonInteraction, session: SetupSession, pageId: string, title: string) {
  const change = session.workspaceChange;
  const connection = session.connection;
  if (!change || !connection) return;
  await interaction.editReply({
    content: [
      `이 채널의 노션 워크스페이스를 **${escapeMarkdown(displayTitle(change.previous.workspaceName, 120))}**에서 **${escapeMarkdown(displayTitle(connection.workspaceName, 120))}**(으)로 변경할까요?`,
      `이 패널은 새 워크스페이스의 **${escapeMarkdown(displayTitle(title, 120))}** 페이지에 연결돼요.`,
      "기존 노션 보드와 태스크는 기존 워크스페이스에 남아요.",
    ].join("\n"),
    components: [buttonRow(
      setupButton(session, "confirmWorkspace", "워크스페이스 변경 확정").setStyle(ButtonStyle.Danger),
      setupButton(session, "pages", "페이지 다시 선택"),
      setupButton(session, "cancel", "취소"),
    )],
    allowedMentions: { parse: [] },
  });
  change.confirmedPageId = pageId;
  delete session.newBoardConfirmation;
}

async function finishSetup(interaction: ButtonInteraction, session: SetupSession, action: string): Promise<void> {
  const selectedPage = session.pagePath.at(-1);
  const workspaceChange = session.workspaceChange;
  const confirmedWorkspace = workspaceChange?.confirmedPageId !== undefined &&
    selectedPage?.id === workspaceChange.confirmedPageId && action === "confirmWorkspace";
  const allowNewBoard = selectedPage !== undefined && session.newBoardConfirmation === selectedPage.id &&
    action === usePageAction(selectedPage.id, true);
  if (!selectedPage || (!allowNewBoard && !confirmedWorkspace && action !== usePageAction(selectedPage.id)) ||
      !session.client || !session.connection || session.confirmingDisconnect) {
    await interaction.followUp({ ...privateReply, content: "현재 목록에서 노션 페이지를 다시 골라 주세요." });
    return;
  }
  const { id: pageId, title } = selectedPage;
  const { id, guildId, notionPageId, notionDatabaseId } = session.project;
  const where = {
    ...projectLinkSnapshot(session.project),
    ...projectNotionSnapshot(workspaceChange?.previous ?? session.connection),
  };
  if (!(await prisma.project.findFirst({ where }))) {
    sessions.delete(id);
    await interaction.editReply({ content: connectionChanged, components: [] });
    return;
  }
  if (workspaceChange && !confirmedWorkspace && !allowNewBoard) {
    await confirmWorkspaceChange(interaction, session, pageId, title);
    return;
  }
  if (!workspaceChange && notionDatabaseId !== null && notionPageId && usePageAction(pageId) === usePageAction(notionPageId)) {
    await interaction.followUp({ ...privateReply, content: "이미 이 페이지에 연결되어 있어요. 다른 페이지를 골라 주세요." });
    return;
  }

  let template;
  try {
    template = await session.client.createTemplate(
      decrypt(session.connection.accessToken), pageId, `${guildId}:${id}`, allowNewBoard,
    );
  } catch (error) {
    if (error instanceof NotionApiError && error.status === 401) {
      await requestAuthorization(interaction, session, true);
      return;
    }
    if (!(error instanceof UnidentifiedTaskBoardError)) throw error;
    await interaction.editReply({
      content: "이 위치에 기존 테스크 보드가 있어요. 이 프로젝트의 보드인지 확인할 수 없어서 새 보드를 만들기 전에 확인이 필요해요.",
      components: [buttonRow(
        setupButton(session, usePageAction(pageId, true), "새 보드 만들기").setStyle(ButtonStyle.Primary),
        setupButton(session, "pages", "목록으로 돌아가기"),
        setupButton(session, "cancel", "취소"),
      )],
    });
    session.newBoardConfirmation = pageId;
    return;
  }
  const board = { notionPageId: pageId, notionDatabaseId: template.databaseId, notionDataSourceId: template.dataSourceId };
  let updated = false;
  try {
    if (workspaceChange) {
      updated = await saveProjectNotionConnection(where, session.connection, board);
    } else {
      const { count } = await prisma.project.updateMany({ where, data: board });
      updated = count > 0;
    }
  } catch (error) {
    await interaction.editReply({ content: setupFailure(error, "save board"), components: [] });
    return;
  } finally {
    sessions.delete(id);
    if (!updated) {
      console.warn(`[notion] project ${id} 연결 저장 실패 (page ${template.templatePageId}, database ${template.databaseId})`);
    }
  }
  if (!updated) {
    await interaction.editReply({ content: connectionChanged, components: [] });
    return;
  }

  const link = new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("노션에서 보기")
    .setURL(`https://www.notion.so/${template.templatePageId.replaceAll("-", "")}`);
  try {
    await interaction.editReply({
      content: workspaceChange
        ? `✓ 이 채널의 노션 워크스페이스를 **${escapeMarkdown(displayTitle(session.connection.workspaceName, 120))}**(으)로 변경하고 **${escapeMarkdown(displayTitle(title, 160))}** 페이지에 연결했어요.`
        : notionDatabaseId === null
        ? `✓ **${escapeMarkdown(displayTitle(title, 160))}** 페이지 안에 테스크 보드를 연결했어요.`
        : `✓ 연결을 **${escapeMarkdown(displayTitle(title, 160))}** 페이지의 테스크 보드로 바꿨어요.`,
      components: [buttonRow(link)],
      allowedMentions: { parse: [] },
    });
  } finally {
    await refreshPanel(interaction.client, id);
  }
}

function projectLinkSnapshot({ id, guildId, notionPageId, notionDatabaseId, notionDataSourceId }: Project) {
  return { id, guildId, notionPageId, notionDatabaseId, notionDataSourceId };
}

async function disconnectProject(interaction: MessageComponentInteraction, session: SetupSession): Promise<void> {
  const projectId = session.project.id;
  const disconnected = await prisma.$transaction(async (tx) => {
    const { count } = await tx.project.updateMany({
      where: projectLinkSnapshot(session.project),
      data: disconnectedBoard,
    });
    if (count === 0) return false;
    await tx.panelNotionConnection.deleteMany({ where: { projectId } });
    return true;
  });
  sessions.delete(projectId);
  if (!disconnected) {
    await interaction.editReply({ content: connectionChanged, components: [] });
    return;
  }

  try {
    await interaction.editReply({ content: "이 패널의 노션 연결을 해제했어요. 기존 보드와 태스크는 그대로 남아 있어요.", components: [] });
  } finally {
    await refreshPanel(interaction.client, projectId);
  }
}

registerHandler("notion", async (interaction, action, _projectId, project) => {
  if (!project || (!interaction.isButton() && !interaction.isStringSelectMenu())) return;
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    await interaction.reply({ ...privateReply, content: "서버 관리 권한이 필요해요." });
    return;
  }
  if ((action === "connect" || action === "settings") && interaction.isButton()) {
    await startSetup(interaction, project, action === "settings");
    return;
  }

  const separator = action.indexOf("-");
  if (separator === -1) {
    await interaction.reply({ ...privateReply, content: expired });
    return;
  }
  const step = action.slice(0, separator);
  const session = activeSession(project.id);
  if (!session || session.id !== action.slice(separator + 1) || session.interaction.user.id !== interaction.user.id) {
    await interaction.reply({ ...privateReply, content: expired });
    return;
  }
  if (session.busy || session.authorizing) {
    await interaction.reply({ ...privateReply, content: "앞선 요청을 처리 중이에요. 잠시 후 다시 시도해 주세요." });
    return;
  }

  session.busy = true;
  try {
    await interaction.deferUpdate();
    if (session.confirmingDisconnect && step !== "cancel" && step !== "confirmDisconnect") {
      await interaction.followUp({ ...privateReply, content: "현재 화면에서 연결 해제를 확인하거나 취소해 주세요." });
      return;
    }
    if (step === "cancel") {
      sessions.delete(project.id);
      await interaction.editReply({ content: "노션 연결 설정을 취소했어요.", components: [] });
    } else if (step === "reauthorize" && session.client && interaction.isButton()) {
      delete session.workspaceChange;
      await requestAuthorization(interaction, session, true);
    } else if (step === "changeWorkspace" && session.client && interaction.isButton()) {
      const previous = await getProjectNotionConnection(project.id);
      if (!previous) {
        await interaction.followUp({ ...privateReply, content: "먼저 노션 워크스페이스를 연결해 주세요." });
        return;
      }
      session.workspaceChange = { previous };
      await requestAuthorization(interaction, session, false);
    } else if (step === "change" && session.project.notionDatabaseId !== null) {
      session.confirmingDisconnect = false;
      const connection = await getProjectNotionConnection(project.id);
      if (!session.client || !connection) {
        await interaction.followUp({ ...privateReply, content: "노션 연결 설정을 확인한 뒤 다시 시도해 주세요." });
        return;
      }
      delete session.workspaceChange;
      session.connection = connection;
      await showPages(interaction, session, [undefined], []);
    } else if (step === "disconnect" && session.project.notionDatabaseId !== null) {
      session.pages.clear();
      session.confirmingDisconnect = true;
      await interaction.editReply({
        content: "이 패널의 연결을 해제할까요? 기존 노션 보드와 태스크는 그대로 남아요.",
        components: [buttonRow(
          setupButton(session, "confirmDisconnect", "연결 해제 확인").setStyle(ButtonStyle.Danger),
          setupButton(session, "cancel", "취소"),
        )],
      });
    } else if (step === "confirmDisconnect" && session.confirmingDisconnect) {
      await disconnectProject(interaction, session);
    } else if (step === "pages" && !session.confirmingDisconnect) {
      await showPages(interaction, session, [undefined]);
    } else if (step === "next" && !session.confirmingDisconnect && session.next) {
      await showPages(interaction, session, [...session.cursors, session.next]);
    } else if (step === "prev" && !session.confirmingDisconnect && session.cursors.length > 1) {
      await showPages(interaction, session, session.cursors.slice(0, -1));
    } else if (step === "up" && !session.confirmingDisconnect && session.pagePath.length) {
      await showPages(interaction, session, [undefined], session.pagePath.slice(0, -1));
    } else if (step === "pick" && interaction.isStringSelectMenu()) {
      const id = interaction.values[0];
      const title = id && session.pages.get(id);
      if (id && title !== undefined) {
        await showPages(interaction, session, [undefined], [...session.pagePath, { id, title }]);
      } else {
        await interaction.followUp({ ...privateReply, content: "현재 목록에서 노션 페이지를 다시 골라 주세요." });
      }
    } else if ((step === "confirmWorkspace" || step.startsWith("usePage") || step.startsWith("newBoard")) && interaction.isButton()) {
      await finishSetup(interaction, session, step);
    } else {
      console.warn(`[notion] 현재 설정 화면에서 처리할 수 없는 요청 (project ${project.id})`);
      await interaction.followUp({ ...privateReply, content: "현재 화면에서 다시 선택해 주세요." });
    }
  } catch (error) {
    await interaction.followUp({ ...privateReply, content: setupFailure(error, "panel action") });
  } finally {
    session.busy = false;
  }
});

registerRoute(notionCallbackPath, async (req, res) => {
  const state = await consumeState(req.query.state, "notion");
  const session = state && [...sessions.values()].find((candidate) =>
    candidate.state === req.query.state && candidate.expiresAt > Date.now() &&
    candidate.project.guildId.toString() === state.guildId && candidate.interaction.user.id === state.discordUserId,
  );
  if (!session?.client) {
    sendResultPage(res, { success: false, title: "노션 연결 실패", message: expired });
    return;
  }

  delete session.state;
  const { id } = session.project;
  const code = req.query.code;
  if (typeof code !== "string" || !code || req.query.error) {
    sessions.delete(id);
    const message = "노션 연결을 허용하지 않았어요. 패널에서 다시 시작할 수 있어요.";
    sendResultPage(res, { success: false, title: "노션 연결 취소", message });
    await session.interaction.editReply({ content: message, components: [] }).catch(() => undefined);
    return;
  }

  session.authorizing = true;
  try {
    const tokens = await session.client.exchange(code);
    const previous = session.authorizationConnection ?? null;
    const where = { ...projectLinkSnapshot(session.project), ...projectNotionSnapshot(previous) };
    const change = session.workspaceChange;
    const credentials: WorkspaceConnection = {
      workspaceId: tokens.workspace_id,
      accessToken: encrypt(tokens.access_token),
      workspaceName: tokens.workspace_name || "Notion",
      connectedBy: toBigIntId(session.interaction.user.id),
      revision: randomUUID(),
      scope: change ? "panel" : previous?.scope ?? "panel",
    };
    if (change) {
      if (!(await prisma.project.findFirst({ where, select: { id: true } }))) {
        sessions.delete(id);
        sendResultPage(res, { success: false, title: "노션 연결 실패", message: connectionChanged });
        await session.interaction.editReply({ content: connectionChanged, components: [] }).catch(() => undefined);
        return;
      }
      if (change.previous.workspaceId === credentials.workspaceId) {
        const message = "현재 연결된 워크스페이스예요. 디스코드에서 변경할 다른 워크스페이스를 선택해 주세요.";
        await requestAuthorization(session.interaction, session, false);
        session.authorizing = false;
        sendResultPage(res, { success: false, title: "다른 워크스페이스를 선택해 주세요", message });
        return;
      }
    } else {
      if (previous && previous.workspaceId !== credentials.workspaceId) {
        sessions.delete(id);
        const message = "이 채널에 연결된 워크스페이스를 다시 인증해 주세요. 다른 워크스페이스는 패널의 [워크스페이스 변경]에서 선택할 수 있어요.";
        sendResultPage(res, { success: false, title: "노션 연결 실패", message });
        await session.interaction.editReply({ content: message, components: [] }).catch(() => undefined);
        return;
      }
      if (!(await saveProjectNotionConnection(where, credentials))) {
        sessions.delete(id);
        sendResultPage(res, { success: false, title: "노션 연결 실패", message: connectionChanged });
        await session.interaction.editReply({ content: connectionChanged, components: [] }).catch(() => undefined);
        return;
      }
    }
    // 워크스페이스를 바꿀 때는 확인을 마칠 때까지 새 인증 정보를 세션에만 둔다.
    session.connection = credentials;
  } catch (error) {
    sessions.delete(id);
    const message = setupFailure(error, "OAuth callback");
    sendResultPage(res, { success: false, title: "노션 연결 실패", message });
    await session.interaction.editReply({ content: message, components: [] }).catch(() => undefined);
    return;
  }

  if (session.expiresAt <= Date.now()) {
    sessions.delete(id);
    sendResultPage(res, { success: true, title: "노션 인증 완료", message: expired });
    return;
  }
  sendResultPage(res, {
    success: true,
    title: session.workspaceChange ? "새 워크스페이스 인증 완료" : "노션 연결 완료",
    message: session.workspaceChange ? "디스코드에서 페이지를 고르고 워크스페이스 변경을 확정해 주세요." : "디스코드로 돌아가세요.",
  });
  try {
    await showPages(session.interaction, session, [undefined], []);
  } catch {
    await session.interaction.editReply({
      content: "노션 인증을 마쳤어요. 페이지 목록을 다시 불러와 주세요.",
      components: [buttonRow(setupButton(session, "pages", "목록 다시 불러오기"), setupButton(session, "cancel", "취소"))],
    }).catch(() => undefined);
  } finally {
    session.authorizing = false;
  }
});
