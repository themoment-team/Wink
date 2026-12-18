import { prisma, type Prisma } from "../../global/db/index.js";
import type { PanelNotionConnection, Project } from "../../generated/prisma/client.js";

type WorkspaceCredentials = Pick<PanelNotionConnection, "workspaceId" | "workspaceName" | "accessToken" | "connectedBy" | "revision">;

export type WorkspaceConnection = WorkspaceCredentials & { scope: "panel" | "guild" };

export async function getProjectNotionState(projectId: number) {
  // 보드와 관계 행을 읽는 쿼리가 같은 DB 스냅샷을 사용하도록 묶는다.
  const [project] = await prisma.$transaction([prisma.project.findUnique({
    where: { id: projectId },
    select: {
      notionDatabaseId: true,
      notionDataSourceId: true,
      notionConnection: true,
      guild: { select: { notionConnection: true } },
    },
  })]);
  if (!project) return null;

  const { notionDatabaseId, notionDataSourceId, notionConnection, guild } = project;
  const legacy = notionDatabaseId !== null ? guild.notionConnection : null;
  let connection: WorkspaceConnection | null = null;
  if (notionConnection) connection = { ...notionConnection, scope: "panel" };
  else if (legacy) connection = { ...legacy, scope: "guild" };

  return { notionDatabaseId, notionDataSourceId, connection };
}

/** 보드가 있는 기존 패널은 패널 인증이 없을 때 서버 인증을 사용한다. */
export async function getProjectNotionConnection(projectId: number): Promise<WorkspaceConnection | null> {
  return (await getProjectNotionState(projectId))?.connection ?? null;
}

export function projectNotionSnapshot(connection: WorkspaceConnection | null): Pick<Prisma.ProjectWhereInput, "notionConnection" | "guild" | "OR"> {
  if (!connection) {
    return { notionConnection: null, OR: [{ notionDatabaseId: null }, { guild: { notionConnection: null } }] };
  }
  const { revision, workspaceId } = connection;
  if (connection.scope === "panel") return { notionConnection: { revision, workspaceId } };
  return { notionConnection: null, guild: { notionConnection: { revision, workspaceId } } };
}

type BoardLink = Pick<Project, "notionPageId" | "notionDatabaseId" | "notionDataSourceId">;

export async function saveProjectNotionConnection(
  where: Prisma.ProjectWhereUniqueInput,
  connection: WorkspaceConnection,
  board?: BoardLink,
): Promise<boolean> {
  const { scope, workspaceId, workspaceName, accessToken, connectedBy, revision } = connection;
  const data = { workspaceId, workspaceName, accessToken, connectedBy, revision, connectedAt: new Date() };
  try {
    await prisma.project.update({
      where,
      data: scope === "guild"
        ? { guild: { update: { notionConnection: { update: data } } } }
        : { ...board, notionConnection: { upsert: { create: data, update: data } } },
    });
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "P2025" || error.code === "P2003")) return false;
    throw error;
  }
}
