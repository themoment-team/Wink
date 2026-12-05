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

/**
 * https://docs.github.com/en/rest/about-the-rest-api/api-versions
 * 2026-12-01 확인: 지원 버전은 2026-03-10, 2022-11-28(2028-03-10 지원 종료).
 * 2026-03-10의 breaking change(has_downloads·단수 assignee 제거 등)는 이 파일이 쓰는 필드
 * (full_name, number, title, html_url, assignees, pull_request)에 영향이 없다.
 * 2026-12-02 확인: 이슈 목록 응답에서 pull_request는 PR에만 있고 일반 이슈에는 없다 (2022-11-28과 동일).
 */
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

function getApp(): App {
  if (app) return app;
  // 비밀키는 config가 시작할 때 읽고 검증해서 PKCS#8로 바꿔 둔다 (여기서 파일을 다시 읽지 않는다)
  const { GITHUB_APP_ID, GITHUB_PRIVATE_KEY } = config;
  if (!GITHUB_APP_ID || !GITHUB_PRIVATE_KEY) {
    throw new Error(".env에 GITHUB_APP_ID와 GITHUB_PRIVATE_KEY_PATH를 설정해 주세요.");
  }
  app = new App({ appId: GITHUB_APP_ID, privateKey: GITHUB_PRIVATE_KEY });
  pinApiVersion(app.octokit); // 설치 토큰 발급 등 앱 자체 요청
  return app;
}

/** GitHub 기능을 쓸 수 있는지 (.env에 GITHUB_APP_ID, GITHUB_PRIVATE_KEY_PATH가 모두 있는지) */
export function isGithubConfigured(): boolean {
  return config.GITHUB_APP_ID !== undefined && config.GITHUB_PRIVATE_KEY !== undefined;
}

let appSlug: string | undefined;

/** 앱 설치 주소에 쓰는 앱 이름(slug). 처음 한 번만 GitHub에 물어보고 기억한다 */
export async function getAppSlug(): Promise<string> {
  if (appSlug) return appSlug;
  const { data } = await getApp().octokit.request("GET /app");
  if (!data?.slug) throw new Error("GitHub App 정보에 slug가 없습니다.");
  appSlug = data.slug;
  return appSlug;
}

export interface InstallationInfo {
  /** 앱을 설치한 계정 (조직 또는 사용자) 로그인 */
  accountLogin: string;
  /** 이 설치의 저장소 선택 설정 페이지 */
  settingsUrl: string;
}

/**
 * 설치 정보를 앱 권한으로 조회한다. 이 앱의 설치가 아니면 Octokit 에러(404)를 던진다.
 */
export async function getInstallation(installationId: bigint): Promise<InstallationInfo> {
  const { data } = await getApp().octokit.request("GET /app/installations/{installation_id}", {
    installation_id: toOctokitId(installationId),
  });
  const account = data.account;
  const login = account && "login" in account ? account.login : (account?.slug ?? "");
  const isOrg = account !== null && "type" in account && account.type === "Organization";
  const settingsUrl = isOrg
    ? `https://github.com/organizations/${login}/settings/installations/${installationId}`
    : `https://github.com/settings/installations/${installationId}`;
  return { accountLogin: login, settingsUrl };
}

export type InstallationOctokit =Awaited<ReturnType<App["getInstallationOctokit"]>>;

function splitFullName(fullName: string): { owner: string; repo: string } {
  const match = /^([\w.-]+)\/([\w.-]+)$/.exec(fullName);
  if (!match) throw new Error(`저장소 이름은 "owner/repo" 형식이어야 합니다: ${fullName}`);
  return { owner: match[1]!, repo: match[2]! };
}

/**
 * 설치(installation) 권한으로 인증된 Octokit을 반환한다. 여기 없는 GitHub API를 직접 호출할 때 사용.
 * 이 Octokit은 그 설치가 접근할 수 있는 모든 저장소를 호출할 수 있으므로, 대상 저장소는
 * 반드시 installationId와 같은 project 레코드(githubRepo)에서 가져온다.
 */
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
 *
 * installationId와 fullName은 서로 맞는지 검사하지 않는다. 같은 설치가 접근할 수 있는 다른 저장소를 넘기면
 * 그 저장소에 이슈가 만들어지므로, 두 값은 반드시 같은 project 레코드(githubInstallationId, githubRepo)에서 함께 가져온다.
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

export interface IssueSummary {
  number: number;
  title: string;
  url: string;
  /** 담당자 GitHub 로그인 목록 (없으면 빈 배열) */
  assignees: string[];
}

/** 이슈 목록에 보여줄 최근 이슈 개수 */
export const ISSUE_LIST_LIMIT = 5;

/**
 * 저장소의 열린 이슈 중 최근에 만들어진 ISSUE_LIST_LIMIT개를 최신순으로 반환한다. 풀 리퀘스트는 빠진다.
 * installationId와 fullName은 createIssue와 마찬가지로 같은 project 레코드에서 함께 가져온다.
 * 앱 설치 해제·저장소 이름 변경·권한 부족(403/404 등)이면 Octokit 에러를 그대로 던진다.
 */
export async function listIssues(installationId: bigint, fullName: string): Promise<IssueSummary[]> {
  const { owner, repo } = splitFullName(fullName);
  const octokit = await getInstallationOctokit(installationId);
  // 풀 리퀘스트가 섞여 오므로 한 페이지를 최대로 받고, 모자라면 다음 페이지를 본다
  const perPage = 100;
  // PR만 많고 이슈는 적은 저장소에서 페이지를 끝까지 넘기지 않도록 요청 횟수를 제한한다
  const maxPages = 3;
  // 페이지를 넘기는 중에 이슈가 추가되면 같은 이슈가 두 번 올 수 있어 번호로 모은다
  const issues = new Map<number, IssueSummary>();
  for (let page = 1; page <= maxPages && issues.size < ISSUE_LIST_LIMIT; page++) {
    const { data } = await octokit.request("GET /repos/{owner}/{repo}/issues", {
      owner,
      repo,
      state: "open",
      sort: "created",
      direction: "desc",
      per_page: perPage,
      page,
    });
    for (const issue of data) {
      // 이 API는 풀 리퀘스트도 이슈로 돌려준다
      if (issue.pull_request) continue;
      issues.set(issue.number, {
        number: issue.number,
        title: issue.title,
        url: issue.html_url,
        assignees: (issue.assignees ?? []).map((user) => user.login),
      });
    }
    if (data.length < perPage) break;
  }
  return [...issues.values()].slice(0, ISSUE_LIST_LIMIT);
}
