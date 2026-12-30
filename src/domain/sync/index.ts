import type { Project } from "../../generated/prisma/client.js";
import { config } from "../../global/config/index.js";
import { prisma } from "../../global/db/index.js";
import {
  ISSUE_TITLE_MAX_LENGTH,
  createIssue,
  findIssueByMarker,
  findLinkedPulls,
  isGithubConfigured,
  type LinkedPull,
} from "../github/github.client.js";
import { NotionApiError, NotionClient, decisionIndex, decisionStep, type SyncBoard, type SyncTask } from "../notion/notion.client.js";
import { taskContext } from "../task/task.context.js";

/**
 * 노션 태스크 ↔ GitHub 자동 동기화 (이슈 #44)
 *
 * 1) 결정 전: 패널에서 만든 태스크는 '결정 전'으로 저장된다 (notion.client.ts createTask)
 * 2) 회의에서 담당자(사람 속성)와 마감일을 정한다
 * 3) 둘 다 채워지면 GitHub 이슈를 만들고 '결정 완료 (이슈화가 됐음)'으로 바꾼다
 *    태스크마다 task_issue_link 한 행을 먼저 만들고(기본 키 중복이면 건너뜀) 이슈를 만들어, 담당자·마감일을 고쳐도 다시 만들지 않는다
 * 4) 이슈에 PR이 연결되면(본문 닫기 키워드 또는 Development 링크) '결정 완료 (진행중)'으로 바꾼다
 * 5) 연결된 PR이 TASK_DONE_BRANCH(기본 develop)에 머지되면 '완료'로 바꾼다
 *
 * 상태는 앞으로만 옮긴다. 사람이 이미 더 뒤 단계로 옮겼거나 '거절됨'으로 둔 태스크는 건드리지 않는다.
 * 웹훅 대신 주기적으로 확인하므로 반영까지 최대 SYNC_INTERVAL_MS가 걸린다.
 */
const SYNC_INTERVAL_MS = 5 * 60 * 1000;
/** 처음 켰을 때 기존 태스크가 한꺼번에 이슈가 되지 않도록 한 번에 만드는 이슈 수를 제한한다 */
const MAX_ISSUES_PER_SCAN = 10;
/** 'creating' 행을 생성 결과 불명으로 보는 시간. 한 번의 이슈 생성 요청보다 충분히 길게 잡는다 */
const CREATING_STALE_MS = 10 * 60 * 1000;

const notion = new NotionClient("", "", new URL("https://localhost/"));

type LinkStatus = "creating" | "issued" | "in_progress" | "done";
const linkRank: Record<LinkStatus, number> = { creating: 0, issued: 1, in_progress: 2, done: 3 };
const stepOf = { issued: decisionStep.issued, in_progress: decisionStep.inProgress, done: decisionStep.done } as const;

function errorSummary(error: unknown): string {
  // 외부 API 응답 본문은 남기지 않고 상태 코드만 남긴다
  if (error instanceof NotionApiError) return `notion status=${error.status}`;
  const status = (error as { status?: unknown }).status;
  if (typeof status === "number") return `github status=${status}`;
  return error instanceof Error ? error.name : "unknown error";
}

/** GitHub 본문에 들어가는 노션 글자가 멘션·HTML 주석으로 동작하지 않게 한다 */
function plain(text: string): string {
  return text.replaceAll("@", "＠").replaceAll("<", "＜").replaceAll(">", "＞").replace(/\s+/g, " ").trim();
}

/** 이슈 본문에 넣는 태스크 표시. 생성 결과를 모를 때 이 표시로 이미 만든 이슈를 찾는다 */
function taskMarker(pageId: string): string {
  return `wink-task:${pageId}`;
}

function issueBody(task: SyncTask): string {
  const people = [...new Set(task.people.map(({ name }) => plain(name)))];
  return [
    "## 개요",
    `노션 태스크 **${plain(task.rawTitle)}**에서 Wink가 자동으로 만든 이슈예요.`,
    "",
    `- 노션: ${task.url}`,
    `- 담당자: ${people.join(", ") || "-"}`,
    `- 마감일: ${task.due ?? "-"}`,
    `- 필요 전공: ${task.teams.map(plain).join(", ") || "-"}`,
    "",
    "## 할 일",
    "- [ ] ",
    "",
    "> PR 본문에 `Closes #이슈번호`를 적거나 PR의 Development에서 이 이슈를 연결하면 노션 상태가 '진행중'으로,",
    `> 그 PR이 \`${config.TASK_DONE_BRANCH}\`에 머지되면 '완료'로 바뀌어요.`,
    "",
    `<!-- ${taskMarker(task.id)} -->`,
  ].join("\n");
}

function issueTitle(task: SyncTask): string {
  const title = task.rawTitle.replace(/\s+/g, " ").trim();
  return title.length > ISSUE_TITLE_MAX_LENGTH ? `${title.slice(0, ISSUE_TITLE_MAX_LENGTH - 1)}…` : title;
}

/** 아직 이슈 단계 전인 태스크인지 ('결정 전', '결정 완료 (아무 작업 X)', 또는 상태 없음) */
function waitingForIssue(task: SyncTask): boolean {
  if (task.decision === null) return true;
  const index = decisionIndex(task.decision);
  return index === decisionStep.undecided || index === decisionStep.decided;
}

/**
 * 이슈 링크만 뒤늦게 적을 때 쓸 상태. 아직 이슈 단계 전이면 '이슈화가 됐음'으로 올리고,
 * 사람이 이미 다른 단계(진행중·완료·거절됨 등)로 옮겼으면 상태는 그대로 두고 링크만 적는다 (null).
 */
function issuedStepFor(task: SyncTask): number | null {
  return waitingForIssue(task) ? decisionStep.issued : null;
}

/** 3) 담당자·마감일이 정해진 태스크의 이슈를 만든다 */
async function createIssues(project: Project, token: string, dataSourceId: string, board: SyncBoard): Promise<void> {
  const tasks = await notion.tasksReadyForIssue(token, dataSourceId, board);
  let created = 0;
  for (const task of tasks) {
    if (created >= MAX_ISSUES_PER_SCAN) break;
    // 한 태스크의 실패(설치 정지·권한 부족·422 등)가 남은 태스크 처리를 막지 않도록 태스크마다 격리한다
    try {
      if (await createIssueForTask(project, token, board, task)) created += 1;
    } catch (error) {
      console.error(`[sync] 이슈 생성 실패 (project ${project.id}, page ${task.id}, ${errorSummary(error)})`);
    }
  }
}

/**
 * 'creating'으로 남은 행 정리. 이슈 생성 도중 재시작·네트워크 오류가 나면 이슈가 만들어졌는지 알 수 없다.
 * 진행 중인 생성과 겹치지 않게 충분히 지난 행만 보고, 본문 표시로 이슈를 찾으면 이어 붙이고 없으면 지워 다시 시도한다.
 */
async function recoverCreating(
  project: Project,
  token: string,
  board: SyncBoard,
  task: SyncTask,
  link: { githubRepo: string; createdAt: Date },
): Promise<void> {
  if (Date.now() - link.createdAt.getTime() < CREATING_STALE_MS) return;
  const key = { projectId_notionPageId: { projectId: project.id, notionPageId: task.id } };
  // GitHub와 DB 시계 차이를 감안해 조금 앞부터 찾는다
  const since = new Date(link.createdAt.getTime() - 10 * 60 * 1000);
  const found = await findIssueByMarker(project.githubInstallationId!, link.githubRepo, taskMarker(task.id), since);
  if (!found) {
    await prisma.taskIssueLink.deleteMany({ where: { projectId: project.id, notionPageId: task.id, status: "creating" } });
    console.warn(`[sync] 생성되지 않은 이슈 기록 정리, 다음 검사에서 다시 만듦 (project ${project.id}, page ${task.id})`);
    return;
  }
  await prisma.taskIssueLink.update({ where: key, data: { issueNumber: BigInt(found.number), status: "issued" } });
  console.log(`[sync] 생성 결과 불명이던 이슈 복구 (project ${project.id}, ${link.githubRepo}#${found.number}, page ${task.id})`);
  if (link.githubRepo === project.githubRepo) {
    await notion.updateTaskProgress(token, task.id, board, issuedStepFor(task), found.url);
  }
}

/** 태스크 하나의 이슈를 만든다. 새로 만들었으면 true */
async function createIssueForTask(project: Project, token: string, board: SyncBoard, task: SyncTask): Promise<boolean> {
  const installationId = project.githubInstallationId!;
  const repo = project.githubRepo!;
  if (task.inTrash || !issueTitle(task)) return false;
  const key = { projectId_notionPageId: { projectId: project.id, notionPageId: task.id } };
  const existing = await prisma.taskIssueLink.findUnique({ where: key });
  if (existing?.status === "creating") {
    await recoverCreating(project, token, board, task, existing);
    return false;
  }
  if (existing) {
    // 이슈는 만들었는데 노션 기록이 실패했던 경우: 이슈 칸이 아직 비어 있으므로 다시 적는다
    if (existing.issueNumber !== null && existing.githubRepo === repo && existing.status === "issued") {
      const url = `https://github.com/${repo}/issues/${existing.issueNumber}`;
      await notion.updateTaskProgress(token, task.id, board, issuedStepFor(task), url);
    }
    return false;
  }
  if (!waitingForIssue(task)) return false;

  try {
    await prisma.taskIssueLink.create({ data: { projectId: project.id, notionPageId: task.id, githubRepo: repo } });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "P2002") return false; // 다른 작업이 먼저 만듦
    throw error;
  }

  let issue;
  try {
    issue = await createIssue(installationId, repo, issueTitle(task), issueBody(task));
  } catch (error) {
    // GitHub가 거절했으면(상태 코드 있음) 이슈가 없으므로 다음 검사에서 다시 시도한다.
    // 시간 초과처럼 결과를 모르면 중복을 막으려고 'creating'으로 남기고, 나중에 recoverCreating이 확인한다.
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number") await prisma.taskIssueLink.delete({ where: key });
    else console.warn(`[sync] 이슈 생성 결과 불명 - ${CREATING_STALE_MS / 60_000}분 뒤 확인 (project ${project.id}, page ${task.id})`);
    throw error;
  }
  await prisma.taskIssueLink.update({ where: key, data: { issueNumber: BigInt(issue.number), status: "issued" } });
  console.log(`[sync] 이슈 생성 (project ${project.id}, ${repo}#${issue.number}, page ${task.id})`);
  await notion.updateTaskProgress(token, task.id, board, decisionStep.issued, issue.url);
  return true;
}
function targetStatus(pulls: LinkedPull[]): "in_progress" | "done" | null {
  if (pulls.some((pull) => pull.merged && pull.base === config.TASK_DONE_BRANCH)) return "done";
  // 닫기만 하고 머지하지 않은 PR은 진행 중으로 보지 않는다
  if (pulls.some((pull) => pull.open || pull.merged)) return "in_progress";
  return null;
}

/** 4)·5) 연결된 PR 상태를 노션에 반영한다 */
async function syncProgress(project: Project, token: string, board: SyncBoard): Promise<void> {
  const repo = project.githubRepo!;
  const links = await prisma.taskIssueLink.findMany({
    where: { projectId: project.id, githubRepo: repo, status: { in: ["issued", "in_progress"] }, issueNumber: { not: null } },
  });
  if (!links.length) return;
  const pulls = await findLinkedPulls(project.githubInstallationId!, repo, links.map((link) => Number(link.issueNumber)));

  for (const link of links) {
    const current = link.status as LinkStatus;
    const target = targetStatus(pulls.get(Number(link.issueNumber)) ?? []);
    if (!target || linkRank[target] <= linkRank[current]) continue;
    try {
      const task = await notion.syncTask(token, link.notionPageId, board);
      const index = task.decision === null ? -1 : decisionIndex(task.decision);
      // 휴지통·거절된 태스크, 사람이 이미 더 뒤 단계로 옮긴 태스크, 사람이 보드에 추가한 모르는 상태(-1)는
      // 상태를 바꾸지 않고 기록만 따라간다. 상태가 비어 있는 태스크는 가장 앞 단계로 보고 옮긴다
      const known = task.decision === null || index !== -1;
      if (!task.inTrash && known && index !== decisionStep.rejected && index < stepOf[target]) {
        await notion.updateTaskProgress(token, task.id, board, stepOf[target]);
      }
      await prisma.taskIssueLink.update({
        where: { projectId_notionPageId: { projectId: project.id, notionPageId: link.notionPageId } },
        data: { status: target },
      });
      console.log(`[sync] 상태 변경 ${current} → ${target} (project ${project.id}, ${repo}#${link.issueNumber})`);
    } catch (error) {
      console.error(`[sync] 상태 반영 실패 (project ${project.id}, ${repo}#${link.issueNumber}, ${errorSummary(error)})`);
    }
  }
}

async function syncProject(project: Project): Promise<void> {
  const context = await taskContext(project);
  if (!context) return;
  const board = await notion.syncBoard(context.token, context.dataSourceId);
  if (!board.decision) {
    console.warn(`[sync] 보드에 '선택' 상태 속성이 없어 동기화하지 않습니다 (project ${project.id})`);
    return;
  }
  // 이슈 생성이 실패해도 이미 만든 이슈의 진행 상황은 반영한다
  try {
    await createIssues(project, context.token, context.dataSourceId, board);
  } catch (error) {
    console.error(`[sync] 이슈 생성 실패 (project ${project.id}, ${errorSummary(error)})`);
  }
  await syncProgress(project, context.token, board);
}

/** startupTasks가 끝난 직후 첫 동기화를 하고, 이후 SYNC_INTERVAL_MS마다 반복한다. 반환값은 종료 함수 */
export function startTaskSyncScheduler(startupTasks: Promise<unknown> = Promise.resolve()): () => Promise<void> {
  let running: Promise<void> | undefined;
  let stopped = false;

  async function scan(): Promise<void> {
    const projects = await prisma.project.findMany({
      where: { notionDatabaseId: { not: null }, githubInstallationId: { not: null }, githubRepo: { not: null } },
      orderBy: { id: "asc" },
    });
    for (const project of projects) {
      if (stopped) return;
      try {
        await syncProject(project);
      } catch (error) {
        console.error(`[sync] 동기화 실패 (project ${project.id}, ${errorSummary(error)})`);
      }
    }
  }

  function runScan(): void {
    if (running || stopped || !isGithubConfigured()) return;
    running = scan().catch((error: unknown) => {
      console.error("[sync] 주기 작업 실패", errorSummary(error));
    }).finally(() => { running = undefined; });
  }

  void startupTasks.then(runScan, runScan);
  const timer = setInterval(runScan, SYNC_INTERVAL_MS);
  timer.unref();
  return async () => { stopped = true; clearInterval(timer); await running; };
}
