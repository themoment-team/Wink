import { prisma, type Prisma } from "../../global/db/index.js";
import type { PanelNotionConnection, Project } from "../../generated/prisma/client.js";

export type WorkspaceCredentials = Pick<PanelNotionConnection, "workspaceId" | "workspaceName" | "accessToken" | "connectedBy">;

export type WorkspaceConnection = WorkspaceCredentials & { scope: "panel" | "guild" };

/** 기존 패널은 서버 연결을 사용하고, 패널에서 별도로 인증한 이후에는 그 패널의 연결을 사용한다. */
export async function getProjectNotionConnection(projectId: number): Promise<WorkspaceConnection | null> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { notionConnection: true, guild: { select: { notionConnection: true } } },
  });
  if (project?.notionConnection) return { ...project.notionConnection, scope: "panel" };
  const legacy = project?.guild.notionConnection;
  return legacy ? { ...legacy, scope: "guild" } : null;
}

export function projectNotionSnapshot(connection: WorkspaceConnection | null): Pick<Prisma.ProjectWhereInput, "notionConnection" | "guild"> {
  if (!connection) return { notionConnection: null, guild: { notionConnection: null } };
  const { workspaceId, accessToken } = connection;
  if (connection.scope === "panel") return { notionConnection: { workspaceId, accessToken } };
  return { notionConnection: null, guild: { notionConnection: { workspaceId, accessToken } } };
}

type BoardLink = Pick<Project, "notionPageId" | "notionDatabaseId" | "notionDataSourceId">;

export async function saveProjectNotionConnection(
  where: Prisma.ProjectWhereUniqueInput,
  credentials: WorkspaceCredentials,
  board?: BoardLink,
): Promise<boolean> {
  const { workspaceId, workspaceName, accessToken, connectedBy } = credentials;
  const data = { workspaceId, workspaceName, accessToken, connectedBy, connectedAt: new Date() };
  try {
    await prisma.project.update({
      where,
      data: { ...board, notionConnection: { upsert: { create: data, update: data } } },
    });
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "P2025") return false;
    throw error;
  }
}
