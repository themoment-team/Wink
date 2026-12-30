import { createPrivateKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
  /** GitHub App ID (선택: 없으면 GitHub 기능을 쓰는 순간 에러) */
  GITHUB_APP_ID: string | undefined;
  /**
   * GitHub App 비밀키 (PKCS#8 PEM, 선택). .env에는 파일 경로(GITHUB_PRIVATE_KEY_PATH)를 적고,
   * 시작할 때 한 번 읽어 검증·변환한 값을 여기에 둔다. 비밀값이므로 로그에 출력하지 않는다.
   */
  GITHUB_PRIVATE_KEY: string | undefined;
  /** GitHub App Client ID (선택: 저장소 연결 시 설치한 사람 확인용. GITHUB_CLIENT_SECRET과 같이 설정) */
  GITHUB_CLIENT_ID: string | undefined;
  /** GitHub App Client secret (비밀값이므로 로그에 출력하지 않는다) */
  GITHUB_CLIENT_SECRET: string | undefined;
  /** 연결된 PR이 이 브랜치에 머지되면 노션 태스크를 '완료'로 바꾼다 (기본 develop) */
  TASK_DONE_BRANCH: string;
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

  const githubAppId = readEnv("GITHUB_APP_ID");
  if (githubAppId !== undefined && !/^\d+$/.test(githubAppId)) {
    fail("GITHUB_APP_ID는 숫자여야 합니다 (GitHub App 설정 페이지의 App ID).");
  }

  // 둘 다 없으면 GitHub 기능 OFF, 하나만 있으면 시작할 때 막는다
  const rawKeyPath = readEnv("GITHUB_PRIVATE_KEY_PATH");
  if ((githubAppId === undefined) !== (rawKeyPath === undefined)) {
    fail("GITHUB_APP_ID와 GITHUB_PRIVATE_KEY_PATH는 같이 설정하거나 같이 비워 두세요.");
  }

  const githubPrivateKey = rawKeyPath === undefined ? undefined : loadGithubPrivateKey(rawKeyPath);

  const githubClientId = readEnv("GITHUB_CLIENT_ID");
  const githubClientSecret = readEnv("GITHUB_CLIENT_SECRET");
  if ((githubClientId === undefined) !== (githubClientSecret === undefined)) {
    fail("GITHUB_CLIENT_ID와 GITHUB_CLIENT_SECRET은 같이 설정하거나 같이 비워 두세요.");
  }

  const taskDoneBranch = readEnv("TASK_DONE_BRANCH") ?? "develop";
  if (!/^[\w./-]{1,255}$/.test(taskDoneBranch)) {
    fail(`TASK_DONE_BRANCH가 올바른 브랜치 이름이 아닙니다: ${taskDoneBranch}`);
  }

  return {
    DISCORD_TOKEN: readEnv("DISCORD_TOKEN")!,
    DATABASE_URL: readEnv("DATABASE_URL")!,
    PORT: port,
    ENCRYPTION_KEY: encryptionKey,
    NOTION_OAUTH: loadNotionOAuth(),
    GITHUB_APP_ID: githubAppId,
    GITHUB_PRIVATE_KEY: githubPrivateKey,
    GITHUB_CLIENT_ID: githubClientId,
    GITHUB_CLIENT_SECRET: githubClientSecret,
    TASK_DONE_BRANCH: taskDoneBranch,
  };
}

/**
 * GitHub App 비밀키 파일을 읽어 검증하고 PKCS#8 PEM으로 바꾼다 (비밀키 검사는 이 함수 한 곳에서만 한다).
 * - 상대 경로는 실행 위치 기준이라, 시작 시점에 절대 경로로 고정해서 읽는다
 * - GitHub가 주는 PKCS#1 키도, PKCS#8 키도 받는다. GitHub App 키는 RSA만 허용한다
 * - 실패하면 키 내용은 출력하지 않고 경로와 원인 코드만 남긴 뒤 시작을 멈춘다
 */
function loadGithubPrivateKey(rawPath: string): string {
  const path = resolve(rawPath);
  let key: KeyObject;
  try {
    key = createPrivateKey(readFileSync(path, "utf8"));
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code ?? "형식 오류";
    fail(`GITHUB_PRIVATE_KEY_PATH를 읽을 수 없습니다: ${path} (${reason})`);
  }
  if (key.asymmetricKeyType !== "rsa") {
    fail(`GITHUB_PRIVATE_KEY_PATH는 RSA 키여야 합니다: ${path} (${key.asymmetricKeyType ?? "알 수 없음"})`);
  }
  return key.export({ type: "pkcs8", format: "pem" }).toString();
}

export const config: Readonly<Config> = Object.freeze(loadConfig());
