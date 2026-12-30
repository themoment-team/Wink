// 1) config 로드 (필수 환경변수가 없으면 여기서 종료)
import { config } from "./global/config/index.js";
import type { Server } from "node:http";
import { Client, Events, GatewayIntentBits } from "discord.js";
import { prisma } from "./global/db/index.js";
import { handleInteraction } from "./global/interaction/index.js";
import { cleanupExpiredStates, startServer } from "./global/oauth/index.js";
import { onGuildJoined } from "./domain/guild/index.js";
import {
  PANEL_COMMAND_NAME,
  checkPanelsOnStartup,
  ensurePanelEmojis,
  handlePanelCommand,
  onChannelDeleted,
  registerPanelCommand,
} from "./domain/panel/index.js";

// ─────────────────────────────────────────────
// 각 기능 등록 (registerHandler / registerRoute 호출하는 파일을 여기서 import)
// startServer() 전에 import 되어야 registerRoute가 동작한다.
import "./domain/notion/index.js";
import "./domain/github/index.js";
import "./domain/task/index.js";
import "./domain/issue/index.js";
import { startAlertScheduler } from "./domain/alert/index.js";
import { startTaskSyncScheduler } from "./domain/sync/index.js";
// ─────────────────────────────────────────────

const STATE_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const SHUTDOWN_TIMEOUT_MS = 10 * 1000;

// ─────────────────────────────────────────────
// 종료 처리
// - 자원은 모듈 스코프에 두어, 시작 중 어디서 실패하든 closeAll()로 닫을 수 있게 한다
// - process.exit()을 바로 부르지 않고 이벤트 루프가 비면서 종료되게 한다
//   (Windows에서 닫히는 중인 핸들이 있을 때 process.exit()을 부르면 libuv assertion으로 죽음)
// - 각 단계는 서로 격리: 하나가 실패해도 나머지는 계속 닫고, closeAll()은 reject 하지 않는다
// - 제한 시간 안에 끝나지 않으면 워치독이 강제 종료한다
// ─────────────────────────────────────────────
let server: Server | undefined;
let client: Client | undefined;
let cleanupTimer: NodeJS.Timeout | undefined;
let stopping = false;
let stopAlerts: (() => Promise<void>) | undefined;
let stopTaskSync: (() => Promise<void>) | undefined;

/** 종료 요청(Ctrl+C 등) 이후 시작 절차를 멈추기 위한 신호 */
class StopRequested extends Error {}

function throwIfStopping(): void {
  if (stopping) throw new StopRequested();
}

/** 종료 단계 하나를 실행하고, 실패해도 로그만 남기고 넘어간다 */
async function closeStep(name: string, close: () => Promise<void>): Promise<void> {
  try {
    await close();
  } catch (error) {
    console.error(`[bot] ${name} 종료 실패:`, error instanceof Error ? error.message : error);
  }
}

/**
 * 지금까지 열린 자원을 모두 닫는다. 여러 번 불러도 안전하다.
 * (각 자원은 닫기 전에 변수에서 꺼내므로 한 번만 닫히고, 나중에 열린 자원도 다시 부르면 닫힌다)
 */
async function closeAll(): Promise<void> {
  if (!stopping) {
    stopping = true;
    setTimeout(() => {
      console.error(`[bot] ${SHUTDOWN_TIMEOUT_MS / 1000}초 안에 종료되지 않아 강제 종료합니다`);
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();
  }

  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = undefined;
  }

  const stopAlertScheduler = stopAlerts;
  stopAlerts = undefined;
  if (stopAlertScheduler) await closeStep("알림 작업", stopAlertScheduler);
  const stopSync = stopTaskSync;
  stopTaskSync = undefined;
  if (stopSync) await closeStep("태스크 동기화", stopSync);
  const discord = client;
  client = undefined;
  if (discord) await closeStep("디스코드 연결", () => discord.destroy());

  const http = server;
  server = undefined;
  if (http) {
    await closeStep("HTTP 서버", () => new Promise<void>((resolve, reject) => {
      http.close((error) => (error ? reject(error) : resolve()));
      // keep-alive·진행 중 커넥션이 남아 있으면 close 콜백이 오지 않으므로 함께 끊는다
      http.closeAllConnections();
    }));
  }

  await closeStep("DB 연결", () => prisma.$disconnect());
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    console.log(`[bot] ${signal} 수신, 종료합니다`);
    void closeAll();
  });
}

// ─────────────────────────────────────────────
// 시작
// ─────────────────────────────────────────────
async function main(): Promise<void> {
  // 2) Prisma 연결
  await prisma.$connect();
  throwIfStopping();
  console.log("[db] 연결됨");

  // 3) Express(OAuth 콜백) 서버 시작
  server = await startServer();
  throwIfStopping();

  // 4) 디스코드 클라이언트
  client = new Client({ intents: [GatewayIntentBits.Guilds] });

  client.once(Events.ClientReady, (readyClient) => {
    console.log(`[bot] ${readyClient.user.tag} 로그인 완료`);
    const startupTasks = (async () => {
      // 로고 이모지를 먼저 준비해야 /패널로 올린 패널 버튼에 로고가 빠지지 않는다
      await ensurePanelEmojis(readyClient);
      await registerPanelCommand(readyClient);
      await checkPanelsOnStartup(readyClient);
    })();
    // 알림 첫 검사는 시작 작업이 끝난 뒤에 한다
    if (!stopping) stopAlerts = startAlertScheduler(readyClient, startupTasks);
    if (!stopping) stopTaskSync = startTaskSyncScheduler(startupTasks);
  });

  client.on(Events.GuildCreate, (guild) => {
    void onGuildJoined(guild.id);
  });

  client.on(Events.ChannelDelete, (channel) => {
    if (!channel.isDMBased()) void onChannelDeleted(channel.guildId, channel.id);
  });

  // /패널 → 패널, 버튼 · 선택 메뉴 · 모달 제출 → 공통 라우터
  client.on(Events.InteractionCreate, (interaction) => {
    if (interaction.isChatInputCommand() && interaction.commandName === PANEL_COMMAND_NAME) {
      void handlePanelCommand(interaction);
      return;
    }
    void handleInteraction(interaction);
  });

  // 만료된 oauth_state 주기적으로 정리
  cleanupTimer = setInterval(() => {
    cleanupExpiredStates().catch((error: unknown) => {
      console.error("[oauth] 만료 state 정리 실패", error instanceof Error ? error.message : error);
    });
  }, STATE_CLEANUP_INTERVAL_MS);
  cleanupTimer.unref();

  await client.login(config.DISCORD_TOKEN);
}

main().catch(async (error: unknown) => {
  // 종료 요청 중에 난 에러(예: Ctrl+C로 로그인이 중단됨)는 실패가 아니다
  if (!stopping && !(error instanceof StopRequested)) {
    // 원래 원인을 먼저 남긴다. 정리 단계 에러는 closeStep이 따로 로그를 남긴다
    console.error("[bot] 시작 실패:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
  // 시작 중 어디서 실패했든, 그때까지 열린 자원을 모두 닫는다
  await closeAll();
});
