import type { Project } from "../../generated/prisma/client.js";
import { prisma } from "../../global/db/index.js";
import { decrypt } from "../../global/util/crypto.js";
import { NotionClient } from "../notion/notion.client.js";
import { getProjectNotionConnection } from "../notion/notion.connection.js";

const notion = new NotionClient("", "", new URL("https://localhost/"));

export interface TaskContext {
  token: string;
  databaseId: string;
  dataSourceId: string;
}

/** 기존 프로젝트에 data_source_id가 없으면 기존 database_id로 조회해 채운다. */
export async function taskContext(project: Project): Promise<TaskContext | null> {
  if (!project.notionDatabaseId) return null;
  const connection = await getProjectNotionConnection(project.id);
  if (!connection) return null;

  const token = decrypt(connection.accessToken);
  let dataSourceId = project.notionDataSourceId;
  if (!dataSourceId) {
    dataSourceId = await notion.taskDataSourceId(token, project.notionDatabaseId);
    await prisma.project.updateMany({
      where: {
        id: project.id,
        guildId: project.guildId,
        notionDatabaseId: project.notionDatabaseId,
        notionDataSourceId: null,
      },
      data: { notionDataSourceId: dataSourceId },
    });
    const current = await prisma.project.findUnique({
      where: { id: project.id },
      select: { notionDatabaseId: true, notionDataSourceId: true },
    });
    if (current?.notionDatabaseId !== project.notionDatabaseId || current.notionDataSourceId !== dataSourceId) {
      return null;
    }
  }

  return { token, databaseId: project.notionDatabaseId, dataSourceId };
}
