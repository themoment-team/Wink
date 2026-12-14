import { randomUUID } from "node:crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  type MessageComponentInteraction,
} from "discord.js";
import { buildCustomId } from "../../global/interaction/index.js";

export interface TaskSession {
  id: string;
  projectId: number;
  userId: string;
  databaseId: string | null;
  dataSourceId: string | null;
  tasks: Map<string, { id: string; title: string }>;
  cursors: (string | undefined)[];
  nextCursor: string | null;
  pageVersion: number;
  selectionVersion: number;
  selected?: { id: string; title: string };
  expiresAt: number;
}

const sessions = new Map<string, TaskSession>();
const activeSessions = new Map<string, string>();
const sessionKey = (projectId: number, userId: string) => `${projectId}:${userId}`;

const sessionCleanup = setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (session.expiresAt > now) continue;
    sessions.delete(id);
    const key = sessionKey(session.projectId, session.userId);
    if (activeSessions.get(key) === id) activeSessions.delete(key);
  }
}, 60_000);
sessionCleanup.unref();

export function createTaskSession(
  projectId: number,
  userId: string,
  databaseId: string | null,
  dataSourceId: string | null,
  tasks: { id: string; title: string }[],
  nextCursor: string | null,
): TaskSession {
  const key = sessionKey(projectId, userId);
  const previous = activeSessions.get(key);
  if (previous) sessions.delete(previous);
  const id = randomUUID().replaceAll("-", "");
  const session: TaskSession = {
    id,
    projectId,
    userId,
    databaseId,
    dataSourceId,
    tasks: new Map(tasks.map((task) => [task.id, task])),
    cursors: [undefined],
    nextCursor,
    pageVersion: 0,
    selectionVersion: 0,
    expiresAt: Date.now() + 10 * 60_000,
  };
  activeSessions.set(key, id);
  sessions.set(id, session);
  return session;
}

export function taskSessionFromAction(action: string, projectId: number, userId: string) {
  const [step, id, rawVersion, rawSelectionVersion] = action.split("-");
  if (!step || !id) return null;
  const key = sessionKey(projectId, userId);
  const session = sessions.get(id);
  if (!session || session.projectId !== projectId || session.userId !== userId ||
      session.expiresAt <= Date.now() || activeSessions.get(key) !== id) {
    sessions.delete(id);
    if (activeSessions.get(key) === id) activeSessions.delete(key);
    return null;
  }
  if (rawVersion !== undefined && Number(rawVersion) !== session.pageVersion) return null;
  if (rawSelectionVersion !== undefined && Number(rawSelectionVersion) !== session.selectionVersion) return null;
  return { step, session, key };
}

export function endTaskSession(session: TaskSession): void {
  sessions.delete(session.id);
  const key = sessionKey(session.projectId, session.userId);
  if (activeSessions.get(key) === session.id) activeSessions.delete(key);
}

export async function showTaskPage(
  interaction: MessageComponentInteraction,
  feature: "task-edit" | "task-delete",
  session: TaskSession,
  label: string,
  cancelAction: string,
): Promise<void> {
  session.pageVersion += 1;
  const menu = new StringSelectMenuBuilder()
    .setCustomId(buildCustomId(feature, `select-${session.id}-${session.pageVersion}`, session.projectId))
    .setPlaceholder(feature === "task-edit" ? "수정할 태스크 선택" : "삭제할 태스크 선택")
    .addOptions([...session.tasks.values()].map(({ id, title }) => ({ label: title.slice(0, 100), value: id })));
  const rows: (ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>)[] = [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
  ];
  const navigation: ButtonBuilder[] = [];
  if (session.cursors.length > 1) {
    navigation.push(new ButtonBuilder()
      .setCustomId(buildCustomId(feature, `prev-${session.id}-${session.pageVersion}`, session.projectId))
      .setLabel("이전").setStyle(ButtonStyle.Secondary));
  }
  if (session.nextCursor) {
    navigation.push(new ButtonBuilder()
      .setCustomId(buildCustomId(feature, `next-${session.id}-${session.pageVersion}`, session.projectId))
      .setLabel("다음").setStyle(ButtonStyle.Secondary));
  }
  navigation.push(new ButtonBuilder()
    .setCustomId(buildCustomId(feature, `${cancelAction}-${session.id}-${session.pageVersion}`, session.projectId))
    .setLabel("취소").setStyle(ButtonStyle.Secondary));
  rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(navigation));
  await interaction.editReply({ content: `${label} (${session.cursors.length}페이지)`, components: rows });
}
