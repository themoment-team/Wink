import {
  ChannelType,
  DiscordAPIError,
  MessageFlags,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  SnowflakeUtil,
  type Client,
  type Guild,
  type GuildBasedChannel,
  type GuildMember,
  type Message,
  type NewsChannel,
  type TextChannel,
} from "discord.js";
import type { Project } from "../../generated/prisma/client.js";
import { prisma } from "../../global/db/index.js";
import { parseCustomId } from "../../global/interaction/index.js";
import { toBigIntId, toStringId } from "../../global/util/discordId.js";
import { ensureGuild } from "../guild/index.js";
import { buildPanelMessage } from "./panel.view.js";

export type PanelChannel = TextChannel | NewsChannel;

/** 패널 전송 전 project의 panelMessageId (디스코드 메시지 ID는 0이 될 수 없음) */
const PENDING_MESSAGE_ID = 0n;

const REQUIRED_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.ReadMessageHistory,
];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 채널/메시지가 실제로 삭제된 경우만 true (일시적인 오류를 삭제로 착각해 project를 지우지 않도록) */
function isUnknown(error: unknown, code: RESTJSONErrorCodes): boolean {
  return error instanceof DiscordAPIError && error.code === code;
}

/**
 * 디스코드가 요청을 확실히 거절했으면 true (권한 없음 등 → 메시지가 만들어지지 않음)
 * 408(시간 초과)·429(요청 과다)·5xx는 일시적일 수 있어 실제로 처리됐는지 알 수 없으므로 제외한다.
 */
function isDefiniteRejection(error: unknown): boolean {
  return error instanceof DiscordAPIError && error.status < 500 && error.status !== 408 && error.status !== 429;
}

// 서버별 직렬 실행
// /패널·시작 점검·채널 삭제·refreshPanel이 같은 서버에서 겹치면 패널이 두 번 올라갈 수 있으므로
// 같은 서버의 작업은 하나씩 순서대로 실행한다.
const guildQueues = new Map<string, Promise<unknown>>();

function runExclusive<T>(guildId: string, task: () => Promise<T>): Promise<T> {
  const previous = guildQueues.get(guildId) ?? Promise.resolve();
  const current = previous.then(task, task);
  const tail = current.catch(() => undefined);
  guildQueues.set(guildId, tail);
  void tail.then(() => {
    if (guildQueues.get(guildId) === tail) guildQueues.delete(guildId);
  });
  return current;
}

export function isPanelChannel(channel: GuildBasedChannel): channel is PanelChannel {
  return channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement;
}

async function canPost(channel: PanelChannel): Promise<boolean> {
  const me: GuildMember = channel.guild.members.me ?? (await channel.guild.members.fetchMe());
  return channel.permissionsFor(me).has(REQUIRED_PERMISSIONS);
}

async function fetchPanelChannel(guild: Guild, channelId: bigint): Promise<PanelChannel | null> {
  try {
    const channel = await guild.channels.fetch(toStringId(channelId));
    return channel && isPanelChannel(channel) ? channel : null;
  } catch (error) {
    if (isUnknown(error, RESTJSONErrorCodes.UnknownChannel)) return null;
    throw error;
  }
}

async function fetchPanelMessage(channel: PanelChannel, messageId: bigint): Promise<Message | null> {
  if (messageId === PENDING_MESSAGE_ID) return null;
  try {
    // 삭제 이벤트를 받지 않으므로(Guilds Intent만 사용) 캐시를 믿지 않고 항상 디스코드에 확인한다
    return await channel.messages.fetch({ message: toStringId(messageId), force: true });
  } catch (error) {
    if (isUnknown(error, RESTJSONErrorCodes.UnknownMessage)) return null;
    throw error;
  }
}

async function safeDelete(message: Message): Promise<void> {
  try {
    await message.delete();
  } catch (error) {
    console.error(`[panel] 메시지 삭제 실패 (message ${message.id}):`, errorMessage(error));
  }
}

async function deleteProjectQuietly(projectId: number): Promise<void> {
  await prisma.project.delete({ where: { id: projectId } }).catch((error: unknown) => {
    console.error(`[panel] project ${projectId} 되돌리기 실패:`, errorMessage(error));
  });
}

function isPanelOf(message: Message, projectId: number): boolean {
  return (
    message.author.id === message.client.user.id &&
    message.components.some(
      (row) =>
        "components" in row &&
        row.components.some(
          (component) =>
            "customId" in component &&
            typeof component.customId === "string" &&
            parseCustomId(component.customId)?.projectId === projectId,
        ),
    )
  );
}

/** 패널은 project 생성 직후 전송되므로 생성 시각 앞뒤 이 범위만 찾는다 (컴퓨터 시계 오차 포함) */
const PANEL_SEARCH_WINDOW_MS = 60 * 1000;

/**
 * 이 project의 패널(봇이 보냈고 버튼 customId에 project.id가 든 메시지)을 찾는다.
 * "최근 N개"가 아니라 project 생성 시각 직후 메시지를 보므로, 그 뒤에 채팅이 많이 쌓여도 놓치지 않는다.
 */
async function findPostedPanel(channel: PanelChannel, project: Project): Promise<Message | null> {
  const createdAt = project.createdAt.getTime();
  let after = SnowflakeUtil.generate({ timestamp: createdAt - PANEL_SEARCH_WINDOW_MS }).toString();

  for (;;) {
    const page = await channel.messages.fetch({ after, limit: 100, cache: false });
    const panel = page.find((message) => isPanelOf(message, project.id));
    if (panel) return panel;
    if (page.size < 100) return null; // 채널 끝까지 봤음

    const newest = page.reduce((a, b) => (a.createdTimestamp > b.createdTimestamp ? a : b));
    if (newest.createdTimestamp > createdAt + PANEL_SEARCH_WINDOW_MS) return null; // 전송 시각 범위를 지남
    after = newest.id;
  }
}

/**
 * 패널 전송 결과를 모른 채 남은 보류 project(메시지 ID가 임시값) 정리
 * 채널에 이 project의 패널이 있으면 메시지 ID를 저장하고, 없으면 project를 지운다.
 */
async function resolvePendingProject(channel: PanelChannel, project: Project): Promise<Project | null> {
  const posted = await findPostedPanel(channel, project);
  if (!posted) {
    await deleteProjectQuietly(project.id);
    console.log(`[panel] 보류 project 정리 - 패널 없음 (channel ${channel.id}, project ${project.id})`);
    return null;
  }
  const resolved = await prisma.project.update({
    where: { id: project.id },
    data: { panelMessageId: toBigIntId(posted.id) },
  });
  console.log(`[panel] 보류 project 복구 (channel ${channel.id}, project ${project.id})`);
  return resolved;
}

/**
 * 새 project + 패널 메시지 생성
 * 버튼 customId에 project.id가 필요하므로 project를 먼저 만들고(메시지 ID는 임시값),
 * 버튼까지 완성된 패널을 한 번에 보낸 뒤 메시지 ID를 저장한다.
 * 보낸 직후 메시지를 수정하면 디스코드 화면에 반영되지 않는 경우가 있어(#9) 수정하지 않는다.
 */
async function createProjectWithPanel(channel: PanelChannel): Promise<Message> {
  const project = await prisma.project.create({
    data: {
      guildId: toBigIntId(channel.guildId),
      panelChannelId: toBigIntId(channel.id),
      panelMessageId: PENDING_MESSAGE_ID,
    },
  });

  let message: Message;
  try {
    message = await channel.send({ ...buildPanelMessage(project), flags: MessageFlags.SuppressNotifications });
  } catch (error) {
    // 디스코드가 요청을 확실히 거절했다면 메시지는 없다.
    // 타임아웃처럼 결과를 모르면 실제로 올라갔는지 채널에서 확인하고 정한다.
    const posted = isDefiniteRejection(error)
      ? null
      : await findPostedPanel(channel, project).catch(() => undefined);
    if (posted === undefined) {
      console.error(`[panel] 패널 전송 결과 확인 실패 - project ${project.id} 보류 (봇 재시작 시 정리)`);
      throw error;
    }
    if (posted === null) {
      await deleteProjectQuietly(project.id);
      throw error;
    }
    message = posted;
  }

  try {
    await prisma.project.update({ where: { id: project.id }, data: { panelMessageId: toBigIntId(message.id) } });
  } catch (error) {
    // 패널을 지운 경우에만 project도 지운다.
    // 패널이 남았는데 project를 지우면 버튼이 동작하지 않으므로 보류 상태로 두고 봇 재시작 시 정리한다.
    const removed = await message.delete().then(
      () => true,
      (deleteError: unknown) => {
        if (isUnknown(deleteError, RESTJSONErrorCodes.UnknownMessage)) return true; // 이미 지워짐
        console.error(`[panel] 메시지 삭제 실패 (message ${message.id}):`, errorMessage(deleteError));
        return false;
      },
    );
    if (removed) await deleteProjectQuietly(project.id);
    else console.error(`[panel] 패널 삭제 실패 - project ${project.id} 보류 (봇 재시작 시 정리)`);
    throw error;
  }

  console.log(`[panel] 패널 게시 - 새 project (guild ${channel.guildId}, channel ${channel.id}, project ${project.id})`);
  return message;
}

/** 같은 채널에 패널을 다시 올리고 panelMessageId 갱신 */
async function repostPanel(channel: PanelChannel, project: Project): Promise<Message> {
  const sent = await channel.send({ ...buildPanelMessage(project), flags: MessageFlags.SuppressNotifications });
  try {
    await prisma.project.update({ where: { id: project.id }, data: { panelMessageId: toBigIntId(sent.id) } });
  } catch (error) {
    await safeDelete(sent);
    throw error;
  }
  console.log(`[panel] 패널 게시 - 기존 project 재사용 (guild ${channel.guildId}, channel ${channel.id}, project ${project.id})`);
  return sent;
}

/**
 * 채널을 지웠다는 건 그 자리의 패널이 필요 없다는 뜻이므로 project를 정리한다.
 * (연결 정보·알림 등록도 함께 삭제됨. 다시 쓰려면 원하는 채널에서 /패널)
 */
async function deleteProjectOfChannel(guildId: string, channelId: bigint): Promise<void> {
  const { count } = await prisma.project.deleteMany({ where: { panelChannelId: channelId } });
  if (count > 0) {
    console.log(`[panel] 패널 채널 삭제로 project 정리 (guild ${guildId}, channel ${toStringId(channelId)})`);
  }
}

/**
 * 기존 project의 패널 확인
 * - 채널이 삭제됐으면: project 정리
 * - 보류 project면: 채널에서 패널을 찾아 복구하거나 정리
 * - 메시지가 삭제됐으면: 아무것도 안 함 (다시 쓰려면 그 채널에서 /패널)
 * - 메시지가 살아 있으면: redraw일 때만 다시 그림
 */
async function checkPanel(guild: Guild, project: Project, redraw: boolean): Promise<boolean> {
  const channel = await fetchPanelChannel(guild, project.panelChannelId);
  if (!channel) {
    await deleteProjectOfChannel(guild.id, project.panelChannelId);
    return false;
  }
  if (project.panelMessageId === PENDING_MESSAGE_ID) {
    const resolved = await resolvePendingProject(channel, project);
    if (!resolved) return false;
    project = resolved;
  }
  if (!redraw) return true;

  const message = await fetchPanelMessage(channel, project.panelMessageId);
  if (!message) return false;
  await message.edit(buildPanelMessage(project));
  return true;
}

export type PostPanelResult =
  | { kind: "created" | "restored" | "exists"; url: string }
  | { kind: "no-permission" };

/**
 * 이 채널에 패널 올리기 (/패널에서 호출)
 * 이미 패널이 있으면 그대로 두고, 메시지만 지워졌으면 같은 project로 다시 올린다.
 */
export function postPanel(channel: PanelChannel): Promise<PostPanelResult> {
  return runExclusive(channel.guildId, async () => {
    if (!(await canPost(channel))) return { kind: "no-permission" };
    await ensureGuild(channel.guildId);

    let existing = await prisma.project.findUnique({ where: { panelChannelId: toBigIntId(channel.id) } });
    if (existing?.panelMessageId === PENDING_MESSAGE_ID) existing = await resolvePendingProject(channel, existing);
    if (existing) {
      const message = await fetchPanelMessage(channel, existing.panelMessageId);
      if (message) return { kind: "exists", url: message.url };
      return { kind: "restored", url: (await repostPanel(channel, existing)).url };
    }
    return { kind: "created", url: (await createProjectWithPanel(channel)).url };
  });
}

/**
 * 봇 시작 시 점검 (ClientReady에서 호출)
 * 꺼져 있는 동안 지워진 패널 채널의 project와, 전송 결과를 모른 채 남은 보류 project를 정리한다.
 * 살아 있는 패널은 지금 코드의 버튼 구성으로 다시 그린다 (배포로 버튼이 바뀌어도 반영되도록).
 * 패널은 새로 올리지 않는다. 에러는 로그만 남기고 throw 하지 않는다.
 */
export async function checkPanelsOnStartup(client: Client<true>): Promise<void> {
  const projects = await prisma.project.findMany({ orderBy: { id: "asc" } }).catch((error: unknown) => {
    console.error("[panel] 시작 점검 실패:", errorMessage(error));
    return [];
  });

  for (const project of projects) {
    const guildId = toStringId(project.guildId);
    const guild = client.guilds.cache.get(guildId);
    if (!guild) continue; // 봇이 나간 서버
    try {
      await runExclusive(guildId, async () => {
        // 대기하는 동안 바뀌었을 수 있으므로 차례가 오면 다시 읽는다
        const latest = await prisma.project.findUnique({ where: { id: project.id } });
        if (latest) await checkPanel(guild, latest, true);
      });
    } catch (error) {
      console.error(`[panel] 패널 확인 실패 (guild ${guildId}, project ${project.id}):`, errorMessage(error));
    }
  }
}

/** 채널 삭제 이벤트 (ChannelDelete에서 호출). 패널 채널이었으면 project 정리 */
export async function onChannelDeleted(guildId: string, channelId: string): Promise<void> {
  try {
    await runExclusive(guildId, () => deleteProjectOfChannel(guildId, toBigIntId(channelId)));
  } catch (error) {
    console.error(`[panel] 패널 채널 정리 실패 (guild ${guildId}, channel ${channelId}):`, errorMessage(error));
  }
}

/**
 * DB의 project 상태로 패널 메시지를 다시 그린다. (노션/GitHub 연결을 마친 뒤 호출)
 * 패널 메시지가 삭제됐으면 아무것도 안 하고(false), 채널이 삭제됐으면 project를 정리한다.
 * 에러는 로그만 남기고 throw 하지 않는다. 다시 그렸으면 true.
 */
export async function refreshPanel(client: Client, projectId: number): Promise<boolean> {
  try {
    const first = await prisma.project.findUnique({ where: { id: projectId }, select: { guildId: true } });
    if (!first) {
      console.warn(`[panel] refreshPanel: project ${projectId}가 없습니다`);
      return false;
    }
    const guildId = toStringId(first.guildId);

    return await runExclusive(guildId, async () => {
      // 대기하는 동안 바뀌었을 수 있으므로 차례가 오면 다시 읽는다
      const project = await prisma.project.findUnique({ where: { id: projectId } });
      if (!project) return false;
      const guild = await client.guilds.fetch(guildId);
      return await checkPanel(guild, project, true);
    });
  } catch (error) {
    console.error(`[panel] 패널 갱신 실패 (project ${projectId}):`, errorMessage(error));
    return false;
  }
}
