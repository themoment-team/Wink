// 1) config 로드 (필수 환경변수가 없으면 여기서 종료)
import { config } from "./global/config/index.js";
import { Client, Events, GatewayIntentBits } from "discord.js";
import { prisma } from "./global/db/index.js";
import { handleInteraction } from "./global/interaction/index.js";
import { cleanupExpiredStates, startServer } from "./global/oauth/index.js";

// ─────────────────────────────────────────────
// 각 기능 등록 (registerHandler / registerRoute 호출하는 파일을 여기서 import)
// startServer() 전에 import 되어야 registerRoute가 동작한다.
// TODO(2번 담당): import "./domain/guild/index.js";  // guildCreate → guild 저장
// TODO(2번 담당): import "./domain/panel/index.js";  // /패널 명령어, 패널 메시지
// TODO(노션 담당): import "./domain/notion/index.js";
// TODO(GitHub 담당): import "./domain/github/index.js";
// TODO(태스크 담당): import "./domain/task/index.js";
// TODO(이슈 담당): import "./domain/issue/index.js";
// TODO(알림 담당): import "./domain/alert/index.js";
// ─────────────────────────────────────────────

const STATE_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;

async function main(): Promise<void> {
  // 2) Prisma 연결
  await prisma.$connect();
  console.log("[db] 연결됨");

  // 3) Express(OAuth 콜백) 서버 시작
  const server = await startServer();

  // 4) 디스코드 클라이언트
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  client.once(Events.ClientReady, (readyClient) => {
    console.log(`[bot] ${readyClient.user.tag} 로그인 완료`);
  });

  // 버튼 · 선택 메뉴 · 모달 제출 → 공통 라우터
  client.on(Events.InteractionCreate, (interaction) => {
    void handleInteraction(interaction);
  });

  // TODO(2번 담당): client.on(Events.GuildCreate, ...) — 봇이 서버에 들어오면 guild 저장
  // TODO(2번 담당): /패널 슬래시 명령어 등록 및 처리 (라우터는 슬래시 명령어를 처리하지 않음)

  // 만료된 oauth_state 주기적으로 정리
  const cleanupTimer = setInterval(() => {
    cleanupExpiredStates().catch((error: unknown) => {
      console.error("[oauth] 만료 state 정리 실패", error instanceof Error ? error.message : error);
    });
  }, STATE_CLEANUP_INTERVAL_MS);
  cleanupTimer.unref();

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[bot] ${signal} 수신, 종료합니다`);
    clearInterval(cleanupTimer);
    await client.destroy();
    server.close();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  await client.login(config.DISCORD_TOKEN);
}

main().catch(async (error: unknown) => {
  console.error("[bot] 시작 실패:", error instanceof Error ? error.message : error);
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
