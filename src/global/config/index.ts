import { config as loadDotenv } from "dotenv";

loadDotenv({ quiet: true });

export const notionCallbackPath = "/notion/callback";

interface NotionOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface Config {
  /** 디스코드 봇 토큰 */
  DISCORD_TOKEN: string;
  /** Prisma DB 주소 (예: file:./dev.db) */
  DATABASE_URL: string;
  /** OAuth 콜백 Express 서버 포트 */
  PORT: number;
  /** AES-256-GCM 키 (32바이트를 base64로 인코딩한 값) */
  ENCRYPTION_KEY: string;
  /** 설정이 유효할 때만 Notion OAuth 연결을 활성화한다. */
  NOTION_OAUTH: Readonly<NotionOAuthConfig> | undefined;
}

const REQUIRED_KEYS = ["DISCORD_TOKEN", "DATABASE_URL", "ENCRYPTION_KEY"] as const;

function fail(message: string): never {
  console.error(`[config] ${message}`);
  console.error("[config] .env.example을 참고해서 .env를 채워 주세요.");
  process.exit(1);
}

function readEnv(key: string): string | undefined {
  const value = process.env[key]?.trim();
  return value ? value : undefined;
}

function loadNotionOAuth(): Readonly<NotionOAuthConfig> | undefined {
  const clientId = readEnv("NOTION_CLIENT_ID");
  const clientSecret = readEnv("NOTION_CLIENT_SECRET");
  const redirectValue = readEnv("NOTION_REDIRECT_URI");
  if (!clientId && !clientSecret && !redirectValue) return;
  if (!clientId || !clientSecret || !redirectValue) {
    console.warn("[config] NOTION_CLIENT_ID, NOTION_CLIENT_SECRET, NOTION_REDIRECT_URI를 함께 설정해 주세요.");
    return;
  }

  const redirectUri = URL.parse(redirectValue);
  if (redirectUri?.protocol !== "https:" || redirectUri.pathname !== notionCallbackPath ||
      redirectUri.username || redirectUri.password || redirectValue.includes("#")) {
    console.warn("[config] NOTION_REDIRECT_URI는 /notion/callback 경로의 HTTPS 주소여야 합니다.");
    return;
  }

  return Object.freeze({ clientId, clientSecret, redirectUri: redirectUri.href });
}

function loadConfig(): Config {
  const missing = REQUIRED_KEYS.filter((key) => readEnv(key) === undefined);
  if (missing.length > 0) {
    fail(`필수 환경변수가 없습니다: ${missing.join(", ")}`);
  }

  const encryptionKey = readEnv("ENCRYPTION_KEY")!;
  if (Buffer.from(encryptionKey, "base64").length !== 32) {
    // 값 자체는 비밀이므로 출력하지 않는다
    fail("ENCRYPTION_KEY는 32바이트를 base64로 인코딩한 값이어야 합니다.");
  }

  const rawPort = readEnv("PORT") ?? "3000";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail(`PORT가 올바른 포트 번호가 아닙니다: ${rawPort}`);
  }

  return {
    DISCORD_TOKEN: readEnv("DISCORD_TOKEN")!,
    DATABASE_URL: readEnv("DATABASE_URL")!,
    PORT: port,
    ENCRYPTION_KEY: encryptionKey,
    NOTION_OAUTH: loadNotionOAuth(),
  };
}

export const config: Readonly<Config> = Object.freeze(loadConfig());
