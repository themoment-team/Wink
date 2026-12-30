import { App } from "@octokit/app";
import { config } from "../../global/config/index.js";
import { toBigIntId } from "../../global/util/discordId.js";
import { calendarDay, type AlertIssue } from "../alert/issues.js";

/** 담당자가 있는 열린 이슈를 오래된 순으로 조회하고 대상 생성 시각을 지나면 중단한다. */
export async function listOpenIssuesForAlerts(
  installationId: bigint,
  fullName: string,
  targets: { githubLogin: string; reminderDays: number }[],
  now: Date,
): Promise<AlertIssue[]> {
  if (!targets.length) return [];
  const cutoffs = new Map<string, number>();
  for (const target of targets) {
    const login = target.githubLogin.toLowerCase();
    const cutoff = calendarDay(now) - target.reminderDays;
    cutoffs.set(login, Math.max(cutoffs.get(login) ?? -Infinity, cutoff));
  }
  const latestCutoff = Math.max(...cutoffs.values());
  const { owner, repo } = splitFullName(fullName);
  const octokit = await getInstallationOctokit(installationId);
  const issues = new Map<number, AlertIssue>();
  for (let page = 1; ; page++) {
    const { data } = await octokit.request("GET /repos/{owner}/{repo}/issues", {
      owner, repo, state: "open", assignee: "*", sort: "created", direction: "asc", per_page: 100, page,
    });
    for (const issue of data) {
      const createdAt = calendarDay(new Date(issue.created_at));
      // 생성일 오름차순이므로 이후 페이지에도 대상이 없다.
      if (createdAt > latestCutoff) return [...issues.values()];
      if (issue.pull_request) continue;
      if (!(issue.assignees ?? []).some((user) => createdAt <= (cutoffs.get(user.login.toLowerCase()) ?? -Infinity))) continue;
      issues.set(issue.number, { number: issue.number, createdAt: issue.created_at, assignees: (issue.assignees ?? []).map((user) => user.login) });
    }
    if (data.length < 100) break;
  }
  return [...issues.values()];
}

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

interface GithubErrorShape {
  status?: unknown;
  response?: { headers?: Record<string, unknown>; data?: unknown };
}

/** Octokit 에러 응답 본문의 message (없으면 빈 문자열). 로그에는 남기지 않는다 */
export function githubErrorMessage(error: unknown): string {
  const data = (error as GithubErrorShape).response?.data;
  const message = typeof data === "object" && data !== null ? (data as { message?: unknown }).message : undefined;
  return typeof message === "string" ? message : "";
}

/**
 * GitHub 요청 한도에 걸린 에러인지.
 * 보조 요청 한도(secondary rate limit)는 retry-after 없이, 남은 요청 수가 0보다 커도 403으로 올 수 있어
 * 헤더와 함께 응답 메시지도 본다.
 * https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit
 */
export function isRateLimited(error: unknown): boolean {
  const { status, response } = error as GithubErrorShape;
  if (status === 429) return true;
  if (status !== 403) return false;
  const headers = response?.headers ?? {};
  const remaining = headers["x-ratelimit-remaining"];
  if (headers["retry-after"] !== undefined || remaining === 0 || remaining === "0") return true;
  return /rate limit/i.test(githubErrorMessage(error));
}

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

/** 저장소 연결까지 쓸 수 있는지 (앱 설정 + 설치한 사람 확인용 Client ID/secret) */
export function isGithubConnectConfigured(): boolean {
  return isGithubConfigured() && config.GITHUB_CLIENT_ID !== undefined && config.GITHUB_CLIENT_SECRET !== undefined;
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
  /** 설치가 정지(Suspend)된 상태인지. 정지된 설치로는 저장소에 접근할 수 없다 */
  suspended: boolean;
}

/**
 * 설치 정보를 앱 권한으로 조회한다. 이 앱의 설치가 아니면(삭제 포함) Octokit 에러(404)를 던진다.
 * 정지(Suspend)된 설치는 이 엔드포인트가 200으로 돌려주므로(suspended_at로 구분), 404처럼 던지지 않고
 * suspended 플래그로 알린다. 호출한 쪽이 삭제(404)와 정지를 모두 "재연결 필요"로 처리할 수 있다.
 */
export async function getInstallation(installationId: bigint): Promise<InstallationInfo> {
  const { data } = await getApp().octokit.request("GET /app/installations/{installation_id}", {
    installation_id: toOctokitId(installationId),
  });
  const account = data.account;
  // 사용자·조직 계정은 login이 있다. 없으면 링크·안내 문구가 깨지므로 진행하지 않는다
  const login = account && "login" in account ? account.login : undefined;
  if (!login) throw new Error(`GitHub 설치 ${installationId}의 계정 이름을 알 수 없습니다.`);
  const isOrg = "type" in account! && account.type === "Organization";
  const settingsUrl = isOrg
    ? `https://github.com/organizations/${login}/settings/installations/${installationId}`
    : `https://github.com/settings/installations/${installationId}`;
  return { accountLogin: login, settingsUrl, suspended: data.suspended_at != null };
}

// ─────────────────────────────────────────────
// 사용자 인증 (설치한 사람 확인)
// Setup URL의 installation_id는 주소창에서 바꿀 수 있으므로, GitHub 로그인으로 받은 사용자 토큰으로
// "이 사용자가 접근할 수 있는 설치"에 그 ID가 있는지 확인한다.
// https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-setup-url
// ─────────────────────────────────────────────

/**
 * GitHub 로그인(사용자 인증) 주소. 돌아오는 곳은 앱 설정의 첫 번째 Callback URL
 * selectAccount를 켜면 이미 로그인돼 있어도 GitHub가 계정 선택 화면을 보여 준다 (계정 변경용).
 */
export function buildUserAuthorizeUrl(state: string, { selectAccount = false } = {}): string {
  const { GITHUB_CLIENT_ID } = config;
  if (!GITHUB_CLIENT_ID) throw new Error(".env에 GITHUB_CLIENT_ID와 GITHUB_CLIENT_SECRET을 설정해 주세요.");
  const params = new URLSearchParams({ client_id: GITHUB_CLIENT_ID, state });
  if (selectAccount) params.set("prompt", "select_account");
  return `https://github.com/login/oauth/authorize?${params.toString()}`;
}

export interface GithubUser {
  id: bigint;
  login: string;
}

/** 사용자 토큰으로 GitHub REST API GET 요청. 토큰은 메모리에서만 쓰고 저장·로그에 남기지 않는다 */
async function githubUserGet<T>(token: string, path: string): Promise<T> {
  const response = await fetch(`https://api.github.com${path}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
    },
  });
  if (!response.ok) throw new Error(`GitHub 요청 실패: GET ${path.split("?")[0]} (status=${response.status})`);
  return (await response.json()) as T;
}

/**
 * 콜백의 code를 사용자 토큰으로 바꾸고, 사용자 정보와 그 사용자가 접근할 수 있는 이 앱의 설치 ID 목록,
 * 그리고 이후 저장소 범위 확인에 쓸 사용자 토큰을 반환한다. 토큰은 호출한 쪽에서 즉시 쓰고 저장하지 않는다.
 */
export async function verifyUserInstallations(code: string): Promise<{ user: GithubUser; installationIds: Set<bigint>; token: string }> {
  const { GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET } = config;
  if (!GITHUB_CLIENT_ID || !GITHUB_CLIENT_SECRET) {
    throw new Error(".env에 GITHUB_CLIENT_ID와 GITHUB_CLIENT_SECRET을 설정해 주세요.");
  }

  const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: GITHUB_CLIENT_ID, client_secret: GITHUB_CLIENT_SECRET, code }),
  });
  const tokenBody = (await tokenResponse.json().catch(() => ({}))) as { access_token?: unknown; error?: unknown };
  if (!tokenResponse.ok || typeof tokenBody.access_token !== "string") {
    // 응답 본문에는 비밀값이 없지만, 원인 파악에 필요한 에러 코드만 남긴다
    throw new Error(`GitHub 사용자 토큰 발급 실패 (status=${tokenResponse.status}, error=${String(tokenBody.error ?? "-")})`);
  }

  const token = tokenBody.access_token;
  const me = await githubUserGet<{ id: number; login: string }>(token, "/user");
  const installationIds = new Set<bigint>();
  const perPage = 100;
  for (let page = 1; ; page++) {
    const data = await githubUserGet<{ installations: { id: number }[] }>(token, `/user/installations?per_page=${perPage}&page=${page}`);
    for (const installation of data.installations) installationIds.add(toBigIntId(String(installation.id)));
    if (data.installations.length < perPage) break;
  }
  return { user: { id: toBigIntId(String(me.id)), login: me.login }, installationIds, token };
}

/**
 * 로그인한 사용자가 이 설치에서 **실제로 접근할 수 있는** 저장소 목록("owner/repo")을 반환한다.
 * 설치 권한이 아니라 사용자 권한으로 조회하므로, 그 설치에 포함돼 있어도
 * 사용자가 볼 수 없는 비공개 저장소는 빠진다. 토큰은 저장하지 않는다.
 */
export async function listUserRepos(token: string, installationId: bigint): Promise<string[]> {
  const id = toOctokitId(installationId);
  const perPage = 100;
  const repos = new Set<string>();
  for (let page = 1; ; page++) {
    const data = await githubUserGet<{ repositories: { full_name: string }[] }>(
      token,
      `/user/installations/${id}/repositories?per_page=${perPage}&page=${page}`,
    );
    for (const repo of data.repositories) repos.add(repo.full_name);
    if (data.repositories.length < perPage) break;
  }
  return [...repos];
}

export type InstallationOctokit = Awaited<ReturnType<App["getInstallationOctokit"]>>;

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

// 저장소 목록은 설치 권한(GET /installation/repositories)이 아니라 사용자 권한(listUserRepos)으로만
// 조회한다. 설치 권한으로 조회하면 로그인한 본인이 접근할 수 없는 저장소까지 노출되기 때문이다.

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

export interface LinkedPull {
  number: number;
  /** PR이 향하는 브랜치 (예: develop) */
  base: string;
  merged: boolean;
  open: boolean;
}

/** 닫기 키워드 (https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue) */
const CLOSING_KEYWORD = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/gi;

/** PR 본문에서 이 저장소 이슈를 가리키는 닫기 키워드의 이슈 번호를 찾는다 ("Closes #12", "fixes: owner/repo#12") */
export function closingIssueNumbers(body: string | null | undefined, fullName: string): Set<number> {
  const numbers = new Set<number>();
  for (const match of (body ?? "").matchAll(CLOSING_KEYWORD)) {
    if (match[1] && match[1].toLowerCase() !== fullName.toLowerCase()) continue;
    numbers.add(Number(match[2]));
  }
  return numbers;
}

/** 저장소별 PR 본문 스캔 결과. checkedUntil은 지금까지 본 PR 중 가장 최근 updated_at */
const pullScans = new Map<string, {
  checkedUntil: string | null;
  pulls: Map<number, { issues: Set<number>; pull: LinkedPull }>;
}>();

/**
 * 이슈마다 연결된 PR을 찾는다.
 * - PR 본문의 닫기 키워드: GitHub는 기본 브랜치로 향하는 PR의 키워드만 연결해 주므로, develop으로 향하는 PR도
 *   잡히도록 최근 수정된 PR(열림·닫힘)을 직접 읽어 본문을 확인한다.
 * - Development 링크(수동 연결)와 기본 브랜치 PR의 키워드: GraphQL closedByPullRequestsReferences로 확인한다.
 * installationId와 fullName은 createIssue처럼 같은 project 레코드에서 함께 가져온다.
 */
export async function findLinkedPulls(
  installationId: bigint,
  fullName: string,
  issueNumbers: number[],
): Promise<Map<number, LinkedPull[]>> {
  const result = new Map<number, Map<number, LinkedPull>>(issueNumbers.map((number) => [number, new Map()]));
  if (!issueNumbers.length) return new Map();
  const { owner, repo } = splitFullName(fullName);
  const octokit = await getInstallationOctokit(installationId);

  // PR 본문 스캔은 저장소별로 메모리에 쌓아 두고, 지난 확인 이후 수정된 PR만 다시 받는다 (보통 요청 1번).
  // 봇을 재시작하면 처음 한 번은 최근 수정 순으로 최대 300개를 받는다. 그보다 오래 방치된 PR은
  // 아래 GraphQL(수동 연결·기본 브랜치)로만 잡힌다.
  const scanKey = `${installationId}:${fullName.toLowerCase()}`;
  const scan = pullScans.get(scanKey) ?? { checkedUntil: null, pulls: new Map() };
  let newest = scan.checkedUntil;
  pages: for (let page = 1; page <= 3; page++) {
    const { data } = await octokit.request("GET /repos/{owner}/{repo}/pulls", {
      owner, repo, state: "all", sort: "updated", direction: "desc", per_page: 100, page,
    });
    for (const pull of data) {
      // ISO 8601 UTC 문자열이라 문자열 비교로 시각을 비교할 수 있다
      if (scan.checkedUntil && pull.updated_at < scan.checkedUntil) break pages;
      if (!newest || pull.updated_at > newest) newest = pull.updated_at;
      scan.pulls.set(pull.number, {
        issues: closingIssueNumbers(pull.body, fullName),
        pull: { number: pull.number, base: pull.base.ref, merged: pull.merged_at !== null, open: pull.state === "open" },
      });
    }
    if (data.length < 100) break;
  }
  scan.checkedUntil = newest;
  pullScans.set(scanKey, scan);
  for (const { issues, pull } of scan.pulls.values()) {
    for (const number of issues) result.get(number)?.set(pull.number, pull);
  }

  // 한 번에 묻는 이슈 수를 제한해 GraphQL 요청 크기를 줄인다
  for (let start = 0; start < issueNumbers.length; start += 20) {
    const chunk = issueNumbers.slice(start, start + 20);
    const fields = chunk.map((number) => `i${number}: issue(number: ${number}) {
      closedByPullRequestsReferences(first: 10, includeClosedPrs: true) { nodes { number baseRefName merged state } }
    }`).join("\n");
    type Refs = { closedByPullRequestsReferences: { nodes: { number: number; baseRefName: string; merged: boolean; state: string }[] } } | null;
    type Data = { repository: Record<string, Refs> | null };
    let data: Data;
    try {
      data = await octokit.graphql<Data>(
        `query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { ${fields} } }`,
        { owner, repo },
      );
    } catch (error) {
      // 삭제·이전된 이슈가 섞이면 그 이슈만 null로 오고 errors가 붙는다. 나머지 결과는 그대로 쓴다
      // (@octokit/graphql의 GraphqlResponseError. 직접 의존하지 않으려고 이름과 모양으로 구분한다)
      const partial = error instanceof Error && error.name === "GraphqlResponseError"
        ? (error as { data?: Data | null }).data : undefined;
      if (!partial) {
        // 쿼리 전체가 실패해도 위에서 PR 본문으로 찾은 연결은 그대로 반영하도록 이 묶음만 건너뛴다
        const status = (error as { status?: unknown }).status;
        console.warn(`[github] 연결된 PR GraphQL 조회 실패 - 본문 키워드 결과만 사용 (${fullName}, ${typeof status === "number" ? `status=${status}` : error instanceof Error ? error.name : "unknown"})`);
        continue;
      }
      data = partial;
    }
    for (const number of chunk) {
      for (const pull of data.repository?.[`i${number}`]?.closedByPullRequestsReferences.nodes ?? []) {
        result.get(number)?.set(pull.number, {
          number: pull.number, base: pull.baseRefName, merged: pull.merged, open: pull.state === "OPEN",
        });
      }
    }
  }
  return new Map([...result].map(([number, pulls]) => [number, [...pulls.values()]]));
}

/**
 * since 이후에 만들어진 이슈 중 본문에 marker가 든 이슈를 찾는다 (최근 300개까지).
 * 이슈 생성 결과를 모를 때 이미 만들어졌는지 확인하는 데 쓴다.
 */
export async function findIssueByMarker(
  installationId: bigint,
  fullName: string,
  marker: string,
  since: Date,
): Promise<{ number: number; url: string } | null> {
  const { owner, repo } = splitFullName(fullName);
  const octokit = await getInstallationOctokit(installationId);
  for (let page = 1; page <= 3; page++) {
    const { data } = await octokit.request("GET /repos/{owner}/{repo}/issues", {
      owner, repo, state: "all", sort: "created", direction: "desc", since: since.toISOString(), per_page: 100, page,
    });
    for (const issue of data) {
      if (new Date(issue.created_at) < since) return null; // 생성일 내림차순이므로 더 볼 필요 없다
      if (!issue.pull_request && issue.body?.includes(marker)) return { number: issue.number, url: issue.html_url };
    }
    if (data.length < 100) break;
  }
  return null;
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
