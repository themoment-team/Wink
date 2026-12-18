import type { Project } from "../../generated/prisma/client.js";
import { prisma } from "../../global/db/index.js";
import { decrypt } from "../../global/util/crypto.js";
import { NotionClient } from "../notion/notion.client.js";
import { getProjectNotionState, projectNotionSnapshot } from "../notion/notion.connection.js";

const notion = new NotionClient("", "", new URL("https://localhost/"));

export interface TaskContext {
  token: string;
  databaseId: string;
  dataSourceId: string;
}

/** 기존 프로젝트에 data_source_id가 없으면 기존 database_id로 조회해 채운다. */
export async function taskContext(project: Project): Promise<TaskContext | null> {
  const state = await getProjectNotionState(project.id);
  if (!state?.connection || !state.notionDatabaseId) return null;

  const { connection, notionDatabaseId: databaseId } = state;
  const token = decrypt(connection.accessToken);
  let dataSourceId = state.notionDataSourceId;
  if (!dataSourceId) {
    dataSourceId = await notion.taskDataSourceId(token, databaseId);
    const where = {
      id: project.id,
      guildId: project.guildId,
      notionDatabaseId: databaseId,
      ...projectNotionSnapshot(connection),
    };
    await prisma.project.updateMany({
      where: { ...where, notionDataSourceId: null },
      data: { notionDataSourceId: dataSourceId },
    });
    const current = await prisma.project.findFirst({ where: { ...where, notionDataSourceId: dataSourceId }, select: { id: true } });
    if (!current) return null;
  }

  return { token, databaseId, dataSourceId };
}
