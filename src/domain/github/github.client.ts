import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { App } from "@octokit/app";
import { config } from "../../global/config/index.js";

/**
 * GitHub App 클라이언트
 *
 * - 앱 객체는 처음 쓸 때 한 번만 만든다 (GitHub 설정이 없는 팀원도 봇은 실행할 수 있게)
 * - 설치 토큰(installation access token) 발급·갱신·캐시는 Octokit이 알아서 한다 → DB에 저장하지 않는다
 * - installationId: DB의 project.githubInstallationId(BigInt)를 Number()로 바꿔서 넘기면 된다
 *   (GitHub installation ID는 Number 안전 범위 안의 값)
 */

let app: App | undefined;

function loadPrivateKey(path: string): string {
  try {
    // GitHub가 주는 PKCS#1 키도, PKCS#8 키도 모두 받아서 PKCS#8로 통일 (형식이 틀리면 여기서 바로 에러)
    return createPrivateKey(readFileSync(path, "utf8")).export({ type: "pkcs8", format: "pem" }).toString();
  } catch (error) {
    // 키 내용이 에러 메시지에 섞이지 않도록 원인 코드만 남긴다
    const reason = (error as NodeJS.ErrnoException).code ?? "형식 오류";
    throw new Error(`GitHub App 비밀키를 읽을 수 없습니다: ${path} (${reason})`);
  }
}

function getApp(): App {
  if (app) return app;
  const { GITHUB_APP_ID, GITHUB_PRIVATE_KEY_PATH } = config;
  if (!GITHUB_APP_ID || !GITHUB_PRIVATE_KEY_PATH) {
    throw new Error(".env에 GITHUB_APP_ID와 GITHUB_PRIVATE_KEY_PATH를 설정해 주세요.");
  }
  app = new App({ appId: GITHUB_APP_ID, privateKey: loadPrivateKey(GITHUB_PRIVATE_KEY_PATH) });
  return app;
}

export type InstallationOctokit = Awaited<ReturnType<App["getInstallationOctokit"]>>;

function splitFullName(fullName: string): { owner: string; repo: string } {
  const match = /^([\w.-]+)\/([\w.-]+)$/.exec(fullName);
  if (!match) throw new Error(`저장소 이름은 "owner/repo" 형식이어야 합니다: ${fullName}`);
  return { owner: match[1]!, repo: match[2]! };
}

/** 설치(installation) 권한으로 인증된 Octokit을 반환한다. 여기 없는 GitHub API를 직접 호출할 때 사용. */
export async function getInstallationOctokit(installationId: number): Promise<InstallationOctokit> {
  return getApp().getInstallationOctokit(installationId);
}

/** 앱이 설치된 저장소의 full_name 목록("owner/repo")을 반환한다. */
export async function listRepos(installationId: number): Promise<string[]> {
  const octokit = await getInstallationOctokit(installationId);
  const perPage = 100;
  const repos: string[] = [];
  for (let page = 1; ; page++) {
    const { data } = await octokit.request("GET /installation/repositories", { per_page: perPage, page });
    repos.push(...data.repositories.map((repo) => repo.full_name));
    if (data.repositories.length < perPage || repos.length >= data.total_count) break;
  }
  return repos;
}

export interface CreatedIssue {
  number: number;
  url: string;
}

/** 저장소에 이슈를 만들고 { number, url }을 반환한다. assignees는 GitHub 로그인 이름 목록. */
export async function createIssue(
  installationId: number,
  fullName: string,
  title: string,
  body?: string,
  assignees?: string[],
): Promise<CreatedIssue> {
  const { owner, repo } = splitFullName(fullName);
  const octokit = await getInstallationOctokit(installationId);
  const { data } = await octokit.request("POST /repos/{owner}/{repo}/issues", {
    owner,
    repo,
    title,
    ...(body !== undefined && { body }),
    ...(assignees !== undefined && assignees.length > 0 && { assignees }),
  });
  return { number: data.number, url: data.html_url };
}
