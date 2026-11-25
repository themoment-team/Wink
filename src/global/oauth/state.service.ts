import { randomBytes } from "node:crypto";
import { prisma } from "../db/index.js";
import { toBigIntId, toStringId } from "../util/discordId.js";

/**
 * OAuth state 관리 (CSRF 방지 + "누가 어느 서버에서 연결을 눌렀는지" 기억)
 *
 * 흐름: 버튼 클릭 → createState() → 인증 URL에 state 붙여서 안내
 *      → 콜백에서 consumeState()로 확인 (한 번 쓰면 삭제됨)
 */
export type OauthStateType = "notion" | "github_install" | "github_user";

const STATE_TTL_MS = 10 * 60 * 1000; // 10분
const STATE_PATTERN = /^[0-9a-f]{64}$/; // 32바이트 hex

export interface ConsumedState {
  guildId: string;
  discordUserId: string;
}

/**
 * 새 state를 만들어 DB에 저장하고 반환한다.
 * 주의: guild 테이블에 해당 guildId가 있어야 한다(FK). guild 저장은 2번 담당(guildCreate).
 */
export async function createState(type: OauthStateType, guildId: string, discordUserId: string): Promise<string> {
  const state = randomBytes(32).toString("hex");
  await prisma.oauthState.create({
    data: {
      state,
      type,
      guildId: toBigIntId(guildId),
      discordUserId: toBigIntId(discordUserId),
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    },
  });
  return state;
}

/**
 * state가 있고 / type이 같고 / 만료되지 않았으면 삭제 후 guildId·discordUserId 반환.
 * 그 외에는 null. (찾은 state는 결과와 상관없이 삭제되어 재사용할 수 없다)
 */
export async function consumeState(state: unknown, type: OauthStateType): Promise<ConsumedState | null> {
  if (typeof state !== "string" || !STATE_PATTERN.test(state)) return null;

  const row = await prisma.oauthState.findUnique({ where: { state } });
  if (!row) return null;

  // 동시에 같은 state로 두 요청이 와도 하나만 성공하도록 삭제 건수로 확인
  const { count } = await prisma.oauthState.deleteMany({ where: { state } });
  if (count === 0) return null;

  if (row.type !== type || row.expiresAt.getTime() <= Date.now()) return null;

  return { guildId: toStringId(row.guildId), discordUserId: toStringId(row.discordUserId) };
}

/** 만료된 state 삭제. 삭제한 개수 반환 */
export async function cleanupExpiredStates(): Promise<number> {
  const { count } = await prisma.oauthState.deleteMany({ where: { expiresAt: { lte: new Date() } } });
  return count;
}
