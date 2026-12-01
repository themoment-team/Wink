import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { App } from "@octokit/app";
import { config } from "../../global/config/index.js";

/**
 * GitHub App 클라이언트
 *
 * - 앱 객체는 처음 쓸 때 한 번만 만든다 (GitHub 설정이 없는 팀원도 봇은 실행할 수 있게)
 * - 설치 토큰(installation access token) 발급·갱신·캐시는 Octokit이 알아서 한다 → DB에 저장하지 않는다
 * - installationId: DB의 project.githubInstallationId(bigint)를 그대로 넘긴다 (Number() 변환은 여기서만 한다)
 * - 모든 요청에 GitHub REST API 버전을 고정해서 보낸다 (기본 버전 2022-11-28은 2028-03-10 지원 종료)
 */

/** https://docs.github.com/en/rest/about-the-rest-api/api-versions */
export const GITHUB_API_VERSION = "2026-03-10";

let app: App | undefined;

type Hookable = Pick<App["octokit"], "hook">;

/** 이 Octokit이 보내는 모든 요청에 API 버전 헤더를 붙인다 */
function pinApiVersion(octokit: Hookable): void {
  octokit.hook.before("request", (options) => {
    options.headers["x-github-api-version"] = GITHUB_API_VERSION;
  });
}

/** DB의 bigint 설치 ID를 Octokit이 받는 number로 바꾼다 (안전 범위를 넘으면 에러) */
function toOctokitId(installationId: bigint): number {
  if (installationId <= 0n || installationId > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`올바르지 않은 GitHub 설치 ID입니다: ${installationId}`);
  }
  return Number(installationId);
}

function loadPrivateKey(path: string): string {
  try {
    // GitHub가 주는 PKCS#1 키도, PKCS#8 키도 모두 받아서 PKCS#8로 통일 (형식이 틀리면 여기서 바로 에러)
    return createPrivateKey(readFileSync(path, "utf8")).export({ type: "pkcs8", format: "pem" }).toString();
  } catch (error) {
    // 키 내용이 에러 메시지에 섞이지 않도록 원인 코드만 남긴다
    const reason = (error as NodeJS.ErrnoException).code ?? "형식 오류";
    throw new Error(`GitHub App 비밀키를 읽을 수 없습니다: ${path} (${reason})`, { cause: error });
  }
}

function getApp(): App {
  if (app) return app;
  const { GITHUB_APP_ID, GITHUB_PRIVATE_KEY_PATH } = config;
  if (!GITHUB_APP_ID || !GITHUB_PRIVATE_KEY_PATH) {
    throw new Error(".env에 GITHUB_APP_ID와 GITHUB_PRIVATE_KEY_PATH를 설정해 주세요.");
  }
  app = new App({ appId: GITHUB_APP_ID, privateKey: loadPrivateKey(GITHUB_PRIVATE_KEY_PATH) });
  pinApiVersion(app.octokit); // 설치 토큰 발급 등 앱 자체 요청
  return app;
}

export type InstallationOctokit = Awaited<ReturnType<App["getInstallationOctokit"]>>;

function splitFullName(fullName: string): { owner: string; repo: string } {
  const match = /^([\w.-]+)\/([\w.-]+)$/.exec(fullName);
  if (!match) throw new Error(`저장소 이름은 "owner/repo" 형식이어야 합니다: ${fullName}`);
  return { owner: match[1]!, repo: match[2]! };
}

/** 설치(installation) 권한으로 인증된 Octokit을 반환한다. 여기 없는 GitHub API를 직접 호출할 때 사용. */
export async function getInstallationOctokit(installationId: bigint): Promise<InstallationOctokit> {
  const octokit = await getApp().getInstallationOctokit(toOctokitId(installationId));
  pinApiVersion(octokit);
  return octokit;
}

/** 앱이 설치된 저장소의 full_name 목록("owner/repo")을 반환한다. */
export async function listRepos(installationId: bigint): Promise<string[]> {
  const octokit = await getInstallationOctokit(installationId);
  const perPage = 100;
  // 페이지를 넘기는 중에 저장소가 바뀌면 같은 저장소가 두 번 올 수 있어 Set으로 모은다
  const repos = new Set<string>();
  for (let page = 1; ; page++) {
    const { data } = await octokit.request("GET /installation/repositories", { per_page: perPage, page });
    for (const repo of data.repositories) repos.add(repo.full_name);
    // total_count는 페이지를 넘기는 중에 바뀔 수 있으므로 마지막 페이지(100개 미만)로만 끝을 판단한다
    if (data.repositories.length < perPage) break;
  }
  return [...repos];
}

/** GitHub 이슈 제목 최대 길이 */
export const ISSUE_TITLE_MAX_LENGTH = 256;

export interface CreatedIssue {
  number: number;
  url: string;
  /** 실제로 담당자로 지정된 GitHub 로그인 (저장소 협업자가 아니면 빠진다) */
  assignees: string[];
  /**
   * 담당자 지정 요청 자체가 실패했으면 true (권한 부족, 담당자 10명 초과 등).
   * false인데 assignees가 비어 있으면: 넘긴 담당자가 없었거나 모두 협업자가 아니어서 빠진 것
   */
  assigneeFailed: boolean;
}

/**
 * 저장소에 이슈를 만들고 { number, url, assignees, assigneeFailed }를 반환한다. assignees는 GitHub 로그인 이름 목록.
 * 담당자 지정은 이슈를 만든 뒤 따로 한다: 협업자가 아닌 로그인이 섞이거나 지정이 실패해도 이슈는 만들어진다.
 */
export async function createIssue(
  installationId: bigint,
  fullName: string,
  title: string,
  body?: string,
  assignees?: string[],
): Promise<CreatedIssue> {
  const trimmedTitle = title.trim();
  if (trimmedTitle.length === 0 || trimmedTitle.length > ISSUE_TITLE_MAX_LENGTH) {
    throw new Error(`이슈 제목은 1~${ISSUE_TITLE_MAX_LENGTH}자여야 합니다 (현재 ${trimmedTitle.length}자)`);
  }

  const { owner, repo } = splitFullName(fullName);
  const octokit = await getInstallationOctokit(installationId);
  const { data: issue } = await octokit.request("POST /repos/{owner}/{repo}/issues", {
    owner,
    repo,
    title: trimmedTitle,
    ...(body !== undefined && { body }),
  });

  const created: CreatedIssue = { number: issue.number, url: issue.html_url, assignees: [], assigneeFailed: false };
  if (assignees === undefined || assignees.length === 0) return created;

  try {
    // 협업자가 아닌 로그인은 GitHub가 조용히 빼고 나머지만 지정한다
    const { data } = await octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/assignees", {
      owner,
      repo,
      issue_number: issue.number,
      assignees,
    });
    created.assignees = (data.assignees ?? []).map((user) => user.login);
  } catch (error) {
    // 이슈는 이미 만들어졌으므로 담당자 지정 실패로 전체를 실패시키지 않는다
    // Octokit 에러 메시지에는 GitHub 응답(실패한 로그인 값 등)이 섞일 수 있어 상태 코드만 남긴다
    created.assigneeFailed = true;
    const status = (error as { status?: unknown }).status;
    console.error(`[github] 이슈 #${issue.number} 담당자 지정 실패 (status=${typeof status === "number" ? status : "-"})`);
  }
  return created;
}
