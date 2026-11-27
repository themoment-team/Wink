import { prisma } from "../../global/db/index.js";
import { toBigIntId } from "../../global/util/discordId.js";

export async function ensureGuild(guildId: string): Promise<void> {
  const id = toBigIntId(guildId);
  await prisma.guild.upsert({
    where: { guildId: id },
    create: { guildId: id },
    update: {},
  });
}

/** 새 서버에 초대됨 (GuildCreate에서 호출). 에러는 로그만 남긴다. */
export async function onGuildJoined(guildId: string): Promise<void> {
  try {
    await ensureGuild(guildId);
  } catch (error) {
    console.error(`[guild] 서버 저장 실패 (guild ${guildId}):`, error instanceof Error ? error.message : error);
  }
}
