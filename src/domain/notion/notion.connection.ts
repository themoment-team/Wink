import { prisma, type Prisma } from "../../global/db/index.js";
import type { PanelNotionConnection, Project } from "../../generated/prisma/client.js";

type WorkspaceCredentials = Pick<PanelNotionConnection, "workspaceId" | "workspaceName" | "accessToken" | "connectedBy" | "revision">;

export type WorkspaceConnection = WorkspaceCredentials & { scope: "panel" | "guild" };

/** 보드가 있는 기존 패널은 패널 인증이 없을 때 서버 인증을 사용한다. */
export async function getProjectNotionConnection(projectId: number): Promise<WorkspaceConnection | null> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { notionDatabaseId: true, notionConnection: true, guild: { select: { notionConnection: true } } },
  });
  if (project?.notionConnection) return { ...project.notionConnection, scope: "panel" };
  const legacy = project && project.notionDatabaseId !== null ? project.guild.notionConnection : null;
  return legacy ? { ...legacy, scope: "guild" } : null;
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
