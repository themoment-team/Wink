import { config as loadDotenv } from "dotenv";

loadDotenv({ quiet: true });

export interface Config {
  /** 디스코드 봇 토큰 */
  DISCORD_TOKEN: string;
  /** Prisma DB 주소 (예: file:./dev.db) */
  DATABASE_URL: string;
  /** OAuth 콜백 Express 서버 포트 */
  PORT: number;
  /** AES-256-GCM 키 (32바이트를 base64로 인코딩한 값) */
  ENCRYPTION_KEY: string;
  /** GitHub App ID (선택: 없으면 GitHub 기능을 쓰는 순간 에러) */
  GITHUB_APP_ID: string | undefined;
  /** GitHub App 비밀키(.pem) 파일 경로 (선택) */
  GITHUB_PRIVATE_KEY_PATH: string | undefined;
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

  const githubAppId = readEnv("GITHUB_APP_ID");
  if (githubAppId !== undefined && !/^\d+$/.test(githubAppId)) {
    fail("GITHUB_APP_ID는 숫자여야 합니다 (GitHub App 설정 페이지의 App ID).");
  }

  return {
    DISCORD_TOKEN: readEnv("DISCORD_TOKEN")!,
    DATABASE_URL: readEnv("DATABASE_URL")!,
    PORT: port,
    ENCRYPTION_KEY: encryptionKey,
    GITHUB_APP_ID: githubAppId,
    GITHUB_PRIVATE_KEY_PATH: readEnv("GITHUB_PRIVATE_KEY_PATH"),
  };
}

export const config: Readonly<Config> = Object.freeze(loadConfig());
