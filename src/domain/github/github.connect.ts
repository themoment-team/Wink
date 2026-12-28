import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type Client,
  type MessageComponentInteraction,
  type ModalSubmitInteraction,
} from "discord.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { RequestHandler, Response } from "express";
import type { Project } from "../../generated/prisma/client.js";
import { prisma } from "../../global/db/index.js";
import { buildCustomId, type RoutableInteraction } from "../../global/interaction/index.js";
import { consumeState, createState, sendResultPage } from "../../global/oauth/index.js";
import { toBigIntId, toStringId } from "../../global/util/discordId.js";
import { ensureGuild } from "../guild/index.js";
import { isGithubConnected, refreshPanel } from "../panel/index.js";
import {
  buildUserAuthorizeUrl,
  getAppSlug,
  getInstallation,
  githubErrorMessage,
  isGithubConnectConfigured,
  isRateLimited,
  listUserRepos,
  verifyUserInstallations,
  type GithubUser,
} from "./github.client.js";

/**
 * GitHub 저장소 연결 흐름
 *
 * 1) 패널 [GitHub 연결] (github:connect:<projectId>, 서버 관리 권한 필요)
 *    → state 생성, 누른 사람에게만 [GitHub에서 설치하기] 링크 안내
 * 2) GitHub에서 앱 설치 → Setup URL(/github/setup?installation_id&setup_action&state)
 *    → state 확인 후 GitHub 로그인(사용자 인증)으로 보낸다
 * 3) GitHub 로그인 → Callback URL(/github/callback?code&state)
 *    → 로그인한 사용자가 접근할 수 있는 설치에 installation_id가 있는지 확인
 *      (Setup URL의 installation_id는 주소창에서 바꿀 수 있어서 그대로 믿지 않는다)
 *    → 이 설치에서 "로그인한 사용자가 실제로 접근할 수 있는" 저장소만 추린다(listUserRepos).
 *      설치 전체가 아니므로, 설치에 포함돼 있어도 본인이 못 보는 비공개 저장소는 뺀다.
 *    → 아직 아무것도 저장하지 않는다. 브라우저에만 일회용 확인 코드를 보여 주고,
 *      1)의 안내 메시지를 [확인 코드 입력] 버튼으로 바꾼다.
 *      (로그인 링크만 넘겨받은 다른 사람이 피해자 권한으로 연결을 가로채는 것을 막는 핵심 단계)
 * 3-1) 확인 코드 입력 (github:confirm → github:confirmSubmit)
 *    → 흐름을 시작한 사람(= 코드를 모르는 공격자가 아니라 본인)이 코드를 맞히면,
 *      그때 내 GitHub 계정(github_user_link, 연결된 계정이 없을 때만)과 저장소 선택 단계로 넘어간다.
 * 4) 저장소 선택 (github:repo:<projectId>) → installationId·githubRepo를 함께 저장, 패널 다시 그리기
 *    고를 수 있는 저장소는 3)에서 확인된, 본인이 접근 가능한 목록뿐이다.
 *    메뉴에 다 못 넣는 저장소(26번째 이후)는 [저장소 이름으로 찾기](github:search → github:searchSubmit)로 고른다.
 *    메뉴를 띄울 때의 연결 상태와 DB가 같을 때만 저장한다 (예전 메뉴가 그사이 바뀐 연결을 덮어쓰지 않게)
 *
 * 저장소 변경 (이미 연결된 패널)
 * 5) [GitHub 레포 변경] (github:change:<projectId>, 서버 관리 권한 필요)
 *    → 설치가 살아 있는지 확인한 뒤 3)과 같이 GitHub 로그인으로 보낸다.
 *      설치 전체가 아니라 "바꾸려는 사람이 접근할 수 있는" 저장소만 고르게 하려는 것이다.
 *      로그인 → 확인 코드 → 저장소 선택(지금 저장소는 제외)으로 4)와 같이 이어진다.
 * 6) [다른 계정의 저장소로 변경] (github:reinstall:<projectId>)
 *    → 다른 계정·조직의 저장소로 옮길 때. 1)~4)를 그대로 다시 진행한다
 *
 * 내 GitHub 계정 연결 (이슈 담당자 지정용)
 *    패널 [GitHub 계정] (github:accountInfo:<projectId>, 권한 필요 없음)에서 알림 등록 없이 확인·연결·변경·해제한다
 * 7) [GitHub 계정 연결] · [GitHub 계정 변경] (github:account:<projectId>) → GitHub 로그인 → 3)과 같은 Callback URL
 *    → 저장소 연결과 똑같이 확인 코드(3-1)를 통과해야 github_user_link에 저장한다.
 *    변경할 때는 계정 선택 화면이 항상 나오게 한다 (이미 로그인한 계정으로 바로 돌아오지 않게)
 * 8) [GitHub 연결 해제] (github:unlink:<projectId>) → github_user_link 삭제. 알림 설정은 그대로 두고, 다시 연결할 버튼을 남긴다
 *
 * 2)~4)에서 1)의 안내 메시지를 고치려면 버튼 interaction이 필요해서 메모리에 들고 있는다.
 * 디스코드 interaction 토큰은 15분, state는 10분 유효하므로 흐름이 살아 있는 동안은 항상 고칠 수 있다.
 * 봇이 재시작되면 메모리가 비므로 브라우저 페이지에서 "다시 눌러 달라"고 안내한다.
 */

export const GITHUB_FEATURE = "github";
const STATE_TTL_MS = 10 * 60 * 1000;
/** 디스코드 interaction 토큰 유효 시간(15분)보다 조금 짧게 */
const SELECTION_TTL_MS = 14 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;
/** 디스코드 선택 메뉴 옵션 최대 개수 */
const SELECT_MAX_OPTIONS = 25;
/** 디스코드 선택 메뉴 옵션 value 최대 길이 */
const SELECT_VALUE_MAX = 100;
const EXPIRED_MESSAGE = "이 연결 요청은 만료됐어요. 패널에서 다시 시작해 주세요.";

interface Flow {
  /** install: 1)~4) 저장소 연결, account: 7) 내 GitHub 계정 연결 */
  kind: "install" | "account";
  projectId: number;
  /** 1)의 버튼 interaction (안내 메시지를 고치는 데 쓴다) */
  interaction: MessageComponentInteraction;
  expiresAt: number;
  /** 2) 이후: Setup URL로 받은 설치 ID (아직 검증 전) */
  installationId?: bigint;
}

/** state → 진행 중인 흐름 (1)~3)) */
const flows = new Map<string, Flow>();

/** 선택 메뉴를 띄울 때의 project 연결 상태. 고를 때 그사이 바뀌었으면 저장하지 않는다 */
interface ConnectionSnapshot {
  installationId: bigint | null;
  repo: string | null;
}

interface Selection {
  installationId: bigint;
  base: ConnectionSnapshot;
  /** 로그인한 사용자가 실제로 접근할 수 있는 저장소만 (설치 전체가 아님) */
  repos: string[];
  expiresAt: number;
}

/**
 * GitHub 로그인을 마친 뒤, 연결을 저장하기 전에 통과해야 하는 본인 확인.
 *
 * 왜 필요한가: 콜백은 "로그인한 GitHub 계정이 이 설치에 접근할 수 있는가"만 확인한다.
 * 디스코드에서 흐름을 시작한 사람과 브라우저에서 로그인한 사람이 같은지는 알 수 없어서,
 * 공격자가 로그인 링크만 피해자에게 넘겨 피해자의 권한으로 연결을 가로챌 수 있었다.
 * 그래서 로그인이 끝나면 브라우저에만 일회용 코드를 보여 주고, 디스코드에서 흐름을 시작한
 * 사람이 그 코드를 입력해야만 저장한다. 둘이 같은 사람이 아니면 코드를 맞출 수 없다.
 */
interface PendingConfirm {
  kind: "install" | "account";
  /** 브라우저에만 표시되는 일회용 코드 (대문자 hex) */
  code: string;
  attempts: number;
  /** 로그인으로 확인된 GitHub 계정 (코드 확인 후에만 저장한다) */
  user: GithubUser;
  // install 전용
  installationId?: bigint;
  /** 사용자가 접근할 수 있는 저장소 목록 */
  repos?: string[];
  base?: ConnectionSnapshot;
  expiresAt: number;
}

/** "projectId:discordUserId"(흐름을 시작한 사람) → 코드 확인 대기 */
const pendingConfirms = new Map<string, PendingConfirm>();
/** 디스코드 모달·브라우저에서 코드를 복사하기 쉽도록 짧은 대문자 hex 8자리 (32비트) */
function newConfirmCode(): string {
  return randomBytes(4).toString("hex").toUpperCase();
}
/** 확인 코드 비교. 길이가 같을 때는 상수 시간으로 비교한다 */
function confirmCodeMatches(entered: string, expected: string): boolean {
  const a = Buffer.from(entered);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
const CONFIRM_TTL_MS = 10 * 60 * 1000;
const CONFIRM_MAX_ATTEMPTS = 5;

function snapshotOf(project: Project): ConnectionSnapshot {
  return { installationId: project.githubInstallationId, repo: project.githubRepo };
}

/** "projectId:discordUserId" → 검증을 마친 설치 (4) 저장소 선택 대기) */
const selections = new Map<string, Selection>();

function selectionKey(projectId: number, userId: string): string {
  return `${projectId}:${userId}`;
}

function sweepExpired(): void {
  const now = Date.now();
  for (const [key, flow] of flows) if (flow.expiresAt <= now) flows.delete(key);
  for (const [key, selection] of selections) if (selection.expiresAt <= now) selections.delete(key);
  for (const [key, pending] of pendingConfirms) if (pending.expiresAt <= now) pendingConfirms.delete(key);
}

// 링크를 열지 않은 흐름도 interaction 객체를 오래 붙잡지 않도록 주기적으로 정리한다
setInterval(sweepExpired, SWEEP_INTERVAL_MS).unref();

function takeFlow(state: unknown): Flow | null {
  sweepExpired();
  if (typeof state !== "string") return null;
  const flow = flows.get(state) ?? null;
  flows.delete(state);
  return flow;
}

/** 같은 패널에서 먼저 시작한 연결 흐름을 끝내고 그 안내 메시지를 만료로 바꾼다 */
function cancelFlowsOf(projectId: number): void {
  for (const [state, flow] of flows) {
    // 계정 연결은 사람마다 따로 진행하므로 저장소 연결을 다시 시작해도 끊지 않는다
    if (flow.projectId !== projectId || flow.kind !== "install") continue;
    flows.delete(state);
    void flow.interaction.editReply({ content: EXPIRED_MESSAGE, components: [] }).catch(() => undefined);
  }
}

function errorMessage(error: unknown): string {
  // Octokit 에러 메시지에는 응답 본문이 섞일 수 있어 상태 코드만 남긴다
  const status = (error as { status?: unknown }).status;
  if (typeof status === "number") return `status=${status}`;
  return error instanceof Error ? error.message : String(error);
}

function repoName(fullName: string): string {
  return fullName.split("/").pop() || fullName;
}

/** 저장소 연결은 패널을 올릴 수 있는 사람(서버 관리 권한)만 할 수 있다 */
function canManage(interaction: RoutableInteraction): boolean {
  return interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ?? false;
}

const NO_PERMISSION_MESSAGE = "GitHub 저장소 연결은 서버 관리 권한이 있는 사람만 할 수 있어요.";

function sendFail(res: Response, message: string, title = "연결 실패"): void {
  sendResultPage(res, { success: false, title, message });
}

// ─────────────────────────────────────────────
// 1) [GitHub 연결] 버튼
// ─────────────────────────────────────────────
async function handleConnect(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isButton() || !interaction.guildId) return;

  if (!canManage(interaction)) {
    await interaction.reply({ content: NO_PERMISSION_MESSAGE, flags: MessageFlags.Ephemeral });
    return;
  }
  if (!isGithubConnectConfigured()) {
    await interaction.reply({
      content: "이 봇에는 GitHub App 설정이 없어요. 관리자에게 알려 주세요.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (isGithubConnected(project)) {
    await interaction.reply({
      content: `이미 \`${project.githubRepo}\` 저장소가 연결되어 있어요.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // 시간이 걸릴 수 있는 GitHub 요청 전에 먼저 응답을 예약한다 (3초 제한)
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await startInstallFlow(interaction, project);
}

/**
 * 앱 설치 링크를 안내하고 1)~4) 흐름을 시작한다. interaction은 이미 응답을 예약(defer)한 상태여야 한다.
 * 이후 단계는 이 interaction의 응답 메시지를 고쳐 가며 진행한다.
 */
async function startInstallFlow(interaction: MessageComponentInteraction, project: Project): Promise<void> {
  // 라우터가 project가 지금 서버의 것인지 확인했으므로 interaction.guildId와 같다
  const guildId = toStringId(project.guildId);
  const slug = await getAppSlug();
  await ensureGuild(guildId); // oauth_state의 FK
  const state = await createState("github_install", guildId, interaction.user.id);
  cancelFlowsOf(project.id);
  flows.set(state, { kind: "install", projectId: project.id, interaction, expiresAt: Date.now() + STATE_TTL_MS });

  const url = `https://github.com/apps/${encodeURIComponent(slug)}/installations/new?state=${state}`;
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setLabel("GitHub에서 설치하기").setStyle(ButtonStyle.Link).setURL(url),
  );
  await interaction.editReply({
    content:
      "아래 버튼을 눌러 GitHub에 앱을 설치해 주세요. 이슈를 만들 저장소만 고르면 돼요.\n-# 링크는 10분 동안 쓸 수 있어요.",
    components: [row],
  });
}

// ─────────────────────────────────────────────
// 2) GitHub Setup URL: 설치 완료 → GitHub 로그인으로 보낸다
// ─────────────────────────────────────────────
export const handleSetup: RequestHandler = async (req, res) => {
  const { installation_id: rawInstallationId, setup_action: setupAction, state } = req.query;

  const consumed = await consumeState(state, "github_install");
  const flow = takeFlow(state);

  // 조직 멤버가 설치를 "요청"만 한 경우: 조직 관리자가 승인해야 설치된다 (installation_id 없음)
  if (setupAction === "request") {
    if (flow) {
      await flow.interaction
        .editReply({ content: "조직 관리자에게 설치를 요청했어요. 승인되면 [GitHub 연결]을 다시 눌러 주세요.", components: [] })
        .catch(() => undefined);
    }
    sendResultPage(res, {
      success: true,
      title: "설치 요청 완료",
      message: "조직 관리자가 승인하면 디스코드에서 [GitHub 연결]을 다시 눌러 주세요.",
    });
    return;
  }

  // 앱 설정에서 저장소를 추가·제거한 뒤 'Redirect on update'로 돌아온 경우. 우리 흐름에서 시작한 게
  // 아니라 state가 없으므로, 아래 !consumed 검사의 "링크가 만료됐어요" 실패 화면으로 떨어지면 안 된다.
  // 저장은 하지 않고(설치 변경은 GitHub에서 이미 끝났다), 디스코드에서 다시 누르라고 안내만 한다.
  // 이미 앱이 설치된 계정에서 [GitHub 연결]을 진행하면 유효한 state와 함께 update로 올 수 있다. 이때는 아래로 이어서 연결한다.
  if (setupAction === "update" && !(consumed && flow)) {
    if (flow) {
      await flow.interaction
        .editReply({ content: "저장소 접근 설정을 바꿨어요. 디스코드에서 [GitHub 연결] 또는 [GitHub 설정]을 다시 눌러 주세요.", components: [] })
        .catch(() => undefined);
    }
    sendResultPage(res, {
      success: true,
      title: "저장소 설정을 반영했어요",
      message: "디스코드로 돌아가 [GitHub 연결] 또는 [GitHub 설정]을 다시 눌러 주세요.",
    });
    return;
  }

  if (!consumed) return sendFail(res, "링크가 만료됐어요. 디스코드에서 [GitHub 연결]을 다시 눌러 주세요.");
  // 봇이 재시작되어 안내 메시지를 잃어버린 경우
  if (!flow) return sendFail(res, "앱 설치는 끝났어요. 디스코드에서 [GitHub 연결]을 한 번 더 눌러 주세요.", "다시 시도해 주세요");
  if (typeof rawInstallationId !== "string" || !/^\d{1,19}$/.test(rawInstallationId)) {
    return sendFail(res, "GitHub 설치 정보가 올바르지 않아요.");
  }

  // 3)에서 쓸 새 state: 같은 사람이 같은 서버에서 이어서 하는 흐름임을 보장한다
  const nextState = await createState("github_user", consumed.guildId, consumed.discordUserId);
  flows.set(nextState, { ...flow, installationId: BigInt(rawInstallationId), expiresAt: Date.now() + STATE_TTL_MS });
  res.redirect(buildUserAuthorizeUrl(nextState));
};

// ─────────────────────────────────────────────
// 3) GitHub Callback URL: 설치한 사람 확인 → 저장소 선택
// ─────────────────────────────────────────────
function repoSelectRow(
  projectId: number,
  repos: string[],
  placeholder = "이슈를 만들 저장소를 골라 주세요",
): ActionRowBuilder<StringSelectMenuBuilder> {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(buildCustomId(GITHUB_FEATURE, "repo", projectId))
    .setPlaceholder(placeholder)
    .addOptions(
      repos.map((fullName) => ({
        label: repoName(fullName).slice(0, 100),
        description: fullName.slice(0, 100),
        value: fullName,
      })),
    );
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
}

const CONNECTION_CHANGED_MESSAGE = "그사이 다른 사람이 GitHub 연결을 바꿨어요. 패널에서 다시 시작해 주세요.";

/**
 * 설치 ID와 저장소를 함께 project에 저장하고 패널을 다시 그린다.
 * 연결 상태가 base(메뉴를 띄울 때 상태)와 같을 때만 저장하고, 그사이 바뀌었으면 false를 반환한다
 * (다른 관리자가 다시 연결한 뒤 예전 메뉴에서 골라 새 연결을 덮어쓰는 것을 막는다)
 */
async function connectRepo(
  client: Client,
  projectId: number,
  installationId: bigint,
  fullName: string,
  base: ConnectionSnapshot,
): Promise<boolean> {
  const { count } = await prisma.project.updateMany({
    where: { id: projectId, githubInstallationId: base.installationId, githubRepo: base.repo },
    data: { githubInstallationId: installationId, githubRepo: fullName },
  });
  if (count === 0) {
    console.warn(`[github] 저장소 연결 취소: 그사이 연결이 바뀜 (project ${projectId})`);
    return false;
  }
  await refreshPanel(client, projectId);
  console.log(`[github] 저장소 연결 (project ${projectId}, installation ${installationId}, repo ${fullName})`);
  return true;
}

export const handleCallback: RequestHandler = async (req, res) => {
  const { code, state, error } = req.query;

  const consumed = await consumeState(state, "github_user");
  const flow = takeFlow(state);
  // 계정 연결(7)은 연결이 끝난 패널에서 시작하므로 [GitHub 연결] 버튼이 없다
  const retryButton = flow?.kind === "account" ? "[GitHub 계정]" : "[GitHub 연결]";

  if (error === "access_denied") {
    if (flow) {
      const expired = flow.kind === "account" ? "GitHub 로그인을 취소했어요. 패널의 [GitHub 계정]을 다시 눌러 주세요." : EXPIRED_MESSAGE;
      await flow.interaction.editReply({ content: expired, components: [] }).catch(() => undefined);
    }
    return sendFail(res, `GitHub 로그인을 취소했어요. 디스코드에서 ${retryButton}을 다시 눌러 주세요.`);
  }
  if (!consumed) return sendFail(res, `링크가 만료됐어요. 디스코드에서 ${retryButton}을 다시 눌러 주세요.`);
  if (typeof code === "string" && code.length > 0 && flow?.kind === "account") {
    return finishAccountLink(res, code, consumed.discordUserId, flow);
  }
  if (!flow || flow.installationId === undefined) {
    return sendFail(res, "디스코드에서 [GitHub 연결]을 한 번 더 눌러 주세요.", "다시 시도해 주세요");
  }
  if (typeof code !== "string" || code.length === 0) return sendFail(res, "GitHub 로그인 정보가 올바르지 않아요.");

  const { installationId, interaction } = flow;

  // 로그인한 GitHub 사용자가 이 설치에 접근할 수 있는지 확인한다
  const { user, installationIds, token } = await verifyUserInstallations(code);
  if (!installationIds.has(installationId)) {
    console.warn(`[github] 설치 확인 실패 (project ${flow.projectId}, installation ${installationId}, github ${user.login})`);
    await interaction.editReply({ content: EXPIRED_MESSAGE, components: [] }).catch(() => undefined);
    return sendFail(res, "이 GitHub 계정으로는 해당 설치에 접근할 수 없어요. 앱을 설치한 계정으로 다시 시도해 주세요.");
  }

  const project = await prisma.project.findUnique({ where: { id: flow.projectId } });
  if (!project || project.guildId.toString() !== consumed.guildId) {
    return sendFail(res, "패널을 찾을 수 없어요. 패널을 다시 올려 주세요.");
  }

  // 이 설치에서 "로그인한 사용자가 실제로 접근할 수 있는" 저장소만 추린다 (설치 전체가 아님).
  // 사용자 토큰 기반 API라 403·404·요청 한도가 날 수 있으므로 감싸고, 실패하면 흐름을 정리한다.
  // 디스코드 선택 메뉴 value는 100자까지라, 넘는 저장소는 고를 수 없게 뺀다 (자르면 검증이 깨진다)
  let repos: string[];
  try {
    repos = (await listUserRepos(token, installationId)).filter((fullName) => fullName.length <= SELECT_VALUE_MAX);
  } catch (error) {
    console.error(`[github] 사용자 저장소 조회 실패 (project ${project.id}, installation ${installationId}, ${errorMessage(error)})`);
    await interaction
      .editReply({ content: "GitHub에서 접근 가능한 저장소를 불러오지 못했어요. 패널에서 다시 시작해 주세요.", components: [] })
      .catch(() => undefined);
    return sendFail(res, "GitHub 저장소를 불러오지 못했어요. 디스코드에서 다시 시작해 주세요.");
  }

  // 로그인한 사람이 디스코드에서 흐름을 시작한 사람과 같은지 확인하기 전까지는 계정도 저장소도 저장하지 않는다.
  // 브라우저에만 일회용 코드를 보여 주고, 흐름을 시작한 사람이 디스코드에서 그 코드를 입력해야 저장한다.
  const confirmCode = newConfirmCode();
  const confirmKey = selectionKey(project.id, consumed.discordUserId);
  pendingConfirms.set(confirmKey, {
    kind: "install",
    code: confirmCode,
    attempts: 0,
    user,
    installationId,
    repos,
    base: snapshotOf(project),
    expiresAt: Date.now() + CONFIRM_TTL_MS,
  });

  // 확인 코드 입력 버튼을 띄우지 못하면 코드가 유일한 진입로를 잃으므로, 코드 화면을 보여 주지 않고
  // 대기 중인 코드도 바로 지운다 (메모리에 10분간 남지 않게).
  try {
    await interaction.editReply({
      content:
        "GitHub 로그인을 확인했어요. 브라우저 화면에 표시된 **확인 코드**를 아래 버튼으로 입력하면 연결돼요.\n-# 흐름을 시작한 본인만 입력할 수 있어요. 코드를 다른 사람에게 알려 주지 마세요.",
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(confirmButton(project.id))],
    });
  } catch (editError) {
    pendingConfirms.delete(confirmKey);
    console.error(`[github] 확인 안내 메시지 수정 실패 (project ${project.id}): ${errorMessage(editError)}`);
    return sendFail(res, "디스코드 안내 메시지를 열 수 없어요. 패널에서 [GitHub 연결]을 다시 눌러 주세요.");
  }

  sendResultPage(res, {
    success: true,
    title: "확인 코드",
    message: `디스코드로 돌아가 아래 코드를 입력하세요.  코드: ${confirmCode}  —  [GitHub 연결]을 누른 본인만 입력하세요. 다른 사람에게 알려 주면 안 돼요.`,
  });
};

// ─────────────────────────────────────────────
// 4) 저장소 선택
// ─────────────────────────────────────────────
const SEARCH_INPUT = "repo";
const OVERFLOW_HINT = `저장소가 많아 앞의 ${SELECT_MAX_OPTIONS}개만 보여요. 목록에 없으면 [저장소 이름으로 찾기]를 눌러 주세요.`;

/** 메뉴에 다 못 넣는 저장소(26번째 이후)를 이름으로 고르는 버튼 */
function searchButton(projectId: number): ButtonBuilder {
  return new ButtonBuilder()
    .setCustomId(buildCustomId(GITHUB_FEATURE, "search", projectId))
    .setLabel("저장소 이름으로 찾기")
    .setStyle(ButtonStyle.Secondary);
}

/** 선택 메뉴·이름 입력 공통: 아직 유효한 selection을 반환한다 (만료됐으면 null) */
function takeSelection(interaction: RoutableInteraction, project: Project): Selection | null {
  sweepExpired();
  return selections.get(selectionKey(project.id, interaction.user.id)) ?? null;
}

/** 입력한 이름을 이 설치의 저장소 이름으로 맞춘다. "owner/repo" 또는 저장소 이름만 (대소문자 무시) */
function matchRepo(repos: string[], input: string): string | null {
  const wanted = input.trim().toLowerCase();
  if (wanted.length === 0) return null;
  const exact = repos.find((fullName) => fullName.toLowerCase() === wanted);
  if (exact) return exact;
  if (wanted.includes("/")) return null;
  const byName = repos.filter((fullName) => repoName(fullName).toLowerCase() === wanted);
  return byName.length === 1 ? byName[0]! : null;
}

/** 고른 저장소를 다시 확인하고 연결한다. interaction은 이미 deferUpdate 한 상태여야 한다 */
async function applyRepoChoice(
  interaction: MessageComponentInteraction | ModalSubmitInteraction,
  project: Project,
  selection: Selection,
  input: string,
): Promise<void> {
  // 선택지를 그대로 믿지 않고, 로그인한 사용자가 접근할 수 있다고 확인된 저장소인지 다시 맞춘다.
  // (설치 전체가 아니라 그 사용자가 볼 수 있는 저장소 목록이라, 남의 비공개 저장소는 고를 수 없다)
  const chosen = matchRepo(selection.repos, input);
  if (!chosen) {
    await interaction.editReply({
      content: `\`${input.trim().slice(0, 100)}\` 저장소를 찾을 수 없거나 앱 권한이 없어요. 패널에서 다시 시작해 주세요.`,
      components: [],
    });
    return;
  }

  selections.delete(selectionKey(project.id, interaction.user.id));
  const previous = selection.base.installationId !== null ? selection.base.repo : null;
  const connected = await connectRepo(interaction.client, project.id, selection.installationId, chosen, selection.base);
  if (!connected) {
    await interaction.editReply({ content: CONNECTION_CHANGED_MESSAGE, components: [] });
    return;
  }
  await interaction.editReply({
    content:
      previous !== null && previous !== chosen
        ? `✅ 이슈를 만들 저장소를 **${chosen}**(으)로 바꿨어요.\n-# 이전 저장소: ${previous}`
        : `✅ **${chosen}** 저장소를 연결했어요. 이제 패널에서 이슈를 만들 수 있어요.`,
    components: [],
  });
}

async function handleRepoSelect(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isStringSelectMenu()) return;

  if (!canManage(interaction)) {
    await interaction.update({ content: NO_PERMISSION_MESSAGE, components: [] });
    return;
  }

  const selection = takeSelection(interaction, project);
  const chosen = interaction.values[0];
  if (!selection || !chosen) {
    await interaction.update({ content: EXPIRED_MESSAGE, components: [] });
    return;
  }

  await interaction.deferUpdate();
  await applyRepoChoice(interaction, project, selection, chosen);
}

// [저장소 이름으로 찾기] 버튼 → 입력창
async function handleRepoSearch(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isButton()) return;

  if (!canManage(interaction)) {
    await interaction.update({ content: NO_PERMISSION_MESSAGE, components: [] });
    return;
  }
  if (!takeSelection(interaction, project)) {
    await interaction.update({ content: EXPIRED_MESSAGE, components: [] });
    return;
  }

  await interaction.showModal(
    new ModalBuilder()
      .setCustomId(buildCustomId(GITHUB_FEATURE, "searchSubmit", project.id))
      .setTitle("저장소 이름으로 찾기")
      .addLabelComponents(
        new LabelBuilder()
          .setLabel("저장소 이름")
          .setDescription("owner/repo 또는 저장소 이름")
          .setTextInputComponent(
            new TextInputBuilder()
              .setCustomId(SEARCH_INPUT)
              .setStyle(TextInputStyle.Short)
              .setRequired(true)
              .setMaxLength(SELECT_VALUE_MAX),
          ),
      ),
  );
}

// 입력창 제출 → 4)와 같이 확인하고 연결
async function handleRepoSearchSubmit(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isModalSubmit() || !interaction.isFromMessage()) return;

  if (!canManage(interaction)) {
    await interaction.update({ content: NO_PERMISSION_MESSAGE, components: [] });
    return;
  }
  const selection = takeSelection(interaction, project);
  if (!selection) {
    await interaction.update({ content: EXPIRED_MESSAGE, components: [] });
    return;
  }

  await interaction.deferUpdate();
  await applyRepoChoice(interaction, project, selection, interaction.fields.getTextInputValue(SEARCH_INPUT));
}

// ─────────────────────────────────────────────
// 본인 확인 (구멍 1 방지)
// GitHub 로그인을 마치면 브라우저에만 일회용 코드를 보여 주고, 디스코드에서 흐름을 시작한 사람이
// 그 코드를 입력해야 연결을 저장한다. 로그인 링크만 넘겨받은 다른 사람은 코드를 알 수 없다.
// ─────────────────────────────────────────────
const CONFIRM_INPUT = "code";

function confirmButton(projectId: number): ButtonBuilder {
  return new ButtonBuilder()
    .setCustomId(buildCustomId(GITHUB_FEATURE, "confirm", projectId))
    .setLabel("확인 코드 입력")
    .setStyle(ButtonStyle.Primary);
}

function takePending(interaction: RoutableInteraction, project: Project): PendingConfirm | null {
  sweepExpired();
  return pendingConfirms.get(selectionKey(project.id, interaction.user.id)) ?? null;
}

async function handleConfirm(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isButton()) return;
  const pending = takePending(interaction, project);
  if (!pending) {
    await interaction.update({ content: EXPIRED_MESSAGE, components: [] });
    return;
  }
  // 저장소 연결은 흐름 도중 권한이 회수됐을 수도 있으므로 마지막 관문에서도 서버 관리 권한을 다시 확인한다
  // (계정 연결은 권한이 필요 없다). 라우터는 권한을 검사하지 않으므로 핸들러가 직접 막아야 한다.
  if (pending.kind === "install" && !canManage(interaction)) {
    await interaction.reply({ content: NO_PERMISSION_MESSAGE, flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.showModal(
    new ModalBuilder()
      .setCustomId(buildCustomId(GITHUB_FEATURE, "confirmSubmit", project.id))
      .setTitle("확인 코드 입력")
      .addLabelComponents(
        new LabelBuilder()
          .setLabel("확인 코드")
          .setDescription("GitHub 로그인 뒤 브라우저 화면에 표시된 코드")
          .setTextInputComponent(
            new TextInputBuilder()
              .setCustomId(CONFIRM_INPUT)
              .setStyle(TextInputStyle.Short)
              .setRequired(true)
              .setMaxLength(16),
          ),
      ),
  );
}

async function handleConfirmSubmit(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isModalSubmit() || !interaction.isFromMessage()) return;
  const key = selectionKey(project.id, interaction.user.id);
  const pending = takePending(interaction, project);
  if (!pending) {
    await interaction.update({ content: EXPIRED_MESSAGE, components: [] });
    return;
  }
  // handleConfirm과 같은 이유로 저장 직전에 서버 관리 권한을 다시 확인한다 (계정 연결은 제외)
  if (pending.kind === "install" && !canManage(interaction)) {
    pendingConfirms.delete(key);
    await interaction.update({ content: NO_PERMISSION_MESSAGE, components: [] });
    return;
  }

  const entered = interaction.fields.getTextInputValue(CONFIRM_INPUT).trim().replace(/\s+/g, "").toUpperCase();
  if (!confirmCodeMatches(entered, pending.code)) {
    pending.attempts += 1;
    if (pending.attempts >= CONFIRM_MAX_ATTEMPTS) {
      pendingConfirms.delete(key);
      await interaction.update({ content: "확인 코드를 여러 번 틀렸어요. 패널에서 다시 시작해 주세요.", components: [] });
      return;
    }
    await interaction.reply({
      content: `확인 코드가 일치하지 않아요. 브라우저 화면의 코드를 다시 확인해 주세요. (남은 횟수 ${CONFIRM_MAX_ATTEMPTS - pending.attempts}회)`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  pendingConfirms.delete(key);
  await interaction.deferUpdate();

  if (pending.kind === "account") {
    await saveUserLink(interaction.user.id, pending.user);
    console.log(`[github] 계정 연결 (discord ${interaction.user.id}, github ${pending.user.login})`);
    await interaction.editReply({
      content: `✅ GitHub 계정 **${pending.user.login}**을 연결했어요. 이슈 담당자 지정과 등록한 알림에 이 계정을 사용해요. 알림은 개인 설정에 따라 다음 정기 검사부터 적용돼요.`,
      components: [],
    });
    return;
  }

  // install: 코드가 맞았으니 이제 계정(없을 때만)과 저장소를 저장한다
  const keptLogin = await saveUserLinkIfAbsent(interaction.user.id, pending.user);
  const keptNote = keptLogin
    ? `\n-# 내 GitHub 계정은 이미 **${keptLogin}**으로 연결돼 있어 그대로 두었어요. 패널의 [GitHub 계정]에서 바꿀 수 있어요.`
    : "";
  await presentRepoStep(interaction, project, pending.installationId!, pending.repos ?? [], pending.base!, keptNote);
}

/**
 * 코드 확인을 마친 뒤, 사용자가 접근할 수 있는 저장소를 고르게 한다 (저장소 1개면 바로 연결).
 * 저장소 변경(base.repo가 있을 때)이면 지금 저장소를 목록에서 빼고 재설치 버튼을 함께 보여 준다.
 * interaction은 이미 deferUpdate 한 상태여야 한다.
 */
async function presentRepoStep(
  interaction: MessageComponentInteraction | ModalSubmitInteraction,
  project: Project,
  installationId: bigint,
  userRepos: string[],
  base: ConnectionSnapshot,
  keptNote: string,
): Promise<void> {
  const changing = base.repo !== null;
  const choices = userRepos.filter((fullName) => fullName !== base.repo);

  let installation;
  try {
    installation = await getInstallation(installationId);
  } catch (error) {
    console.error(`[github] 설치 조회 실패 (project ${project.id}, installation ${installationId}, ${errorMessage(error)})`);
    await interaction.editReply({ content: "GitHub 정보를 불러오지 못했어요. 패널에서 다시 시작해 주세요.", components: [] }).catch(() => undefined);
    return;
  }
  // handleChange에서 걸렀더라도, 그 뒤 로그인·확인 코드까지 걸리는 동안(최대 수십 분) 설치가 정지될 수 있다.
  if (installation.suspended) {
    console.warn(`[github] 저장소 선택: 설치가 정지됨 (project ${project.id}, installation ${installationId})`);
    await interaction.editReply({
      content: `연결된 GitHub 앱 설치가 정지돼서 저장소를 불러올 수 없어요.\nGitHub에서 정지를 해제하거나, 아래 버튼을 눌러 다시 연결해 주세요.`,
      components: [reinstallRow(project.id)],
    }).catch(() => undefined);
    return;
  }
  const addRepoLink = `찾는 저장소가 없나요? [GitHub 앱 설정에서 저장소 추가](<${installation.settingsUrl}>)`;
  const head = changing
    ? `지금은 **${base.repo}** 저장소에 이슈를 만들고 있어요.`
    : `✅ **${installation.accountLogin}**에 로그인했어요.${keptNote}`;

  try {
    if (choices.length === 0) {
      await interaction.editReply({
        content: changing
          ? `${head}\n바꿀 수 있는 다른 저장소가 없어요. ${addRepoLink} 후 다시 눌러 주세요.`
          : `${head}\n연결할 수 있는 저장소가 없어요. 접근 권한이 있는 저장소를 앱에 추가한 뒤 [GitHub 연결]을 다시 눌러 주세요.\n-# ${addRepoLink}`,
        components: changing ? [reinstallRow(project.id)] : [],
      });
      return;
    }
    if (choices.length === 1) {
      const only = choices[0]!;
      const connected = await connectRepo(interaction.client, project.id, installationId, only, base);
      await interaction.editReply({
        content: connected
          ? changing
            ? `✅ 이슈를 만들 저장소를 **${only}**(으)로 바꿨어요.\n-# 이전 저장소: ${base.repo}`
            : `${head}\n✅ **${only}** 저장소를 연결했어요. 이제 패널에서 이슈를 만들 수 있어요.`
          : CONNECTION_CHANGED_MESSAGE,
        components: [],
      });
      return;
    }

    selections.set(selectionKey(project.id, interaction.user.id), {
      installationId,
      base,
      repos: choices,
      expiresAt: Date.now() + SELECTION_TTL_MS,
    });
    const tooMany = choices.length > SELECT_MAX_OPTIONS;
    const overflow = tooMany ? `\n-# ${OVERFLOW_HINT}` : "";
    const extra = changing ? reinstallRow(project.id) : new ActionRowBuilder<ButtonBuilder>();
    if (tooMany) extra.addComponents(searchButton(project.id));
    const rows: (ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>)[] = [
      repoSelectRow(project.id, choices.slice(0, SELECT_MAX_OPTIONS), changing ? "바꿀 저장소를 골라 주세요" : undefined),
    ];
    if (extra.components.length > 0) rows.push(extra);
    await interaction.editReply({
      content: `${head} ${changing ? "바꿀" : "이슈를 만들"} 저장소를 골라 주세요.\n-# ${addRepoLink}${overflow}`,
      components: rows,
    });
  } catch (editError) {
    console.error(`[github] 저장소 선택 안내 실패 (project ${project.id}): ${errorMessage(editError)}`);
  }
}

/**
 * 이미 설치된(installationId) 저장소를 바꿀 때, 본인이 접근할 수 있는 저장소만 고르도록 GitHub 로그인으로 보낸다.
 * 앱 설치 화면은 건너뛰고 바로 사용자 인증만 한다. interaction은 이미 defer 한 상태여야 한다.
 */
async function startRepoLoginFlow(interaction: MessageComponentInteraction, project: Project, installationId: bigint): Promise<void> {
  const guildId = toStringId(project.guildId);
  await ensureGuild(guildId); // oauth_state의 FK
  const key = selectionKey(project.id, interaction.user.id);
  pendingConfirms.delete(key);
  selections.delete(key);
  const state = await createState("github_user", guildId, interaction.user.id);
  cancelFlowsOf(project.id);
  flows.set(state, { kind: "install", projectId: project.id, interaction, installationId, expiresAt: Date.now() + STATE_TTL_MS });
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setLabel("GitHub 로그인")
      .setStyle(ButtonStyle.Link)
      .setURL(buildUserAuthorizeUrl(state, { selectAccount: true })),
  );
  await interaction.editReply({
    content:
      "본인이 접근할 수 있는 저장소만 보여 드리기 위해 GitHub 로그인이 필요해요. 아래 버튼으로 로그인해 주세요.\n-# 링크는 10분 동안 쓸 수 있어요.",
    components: [row],
  });
}

// ─────────────────────────────────────────────
// 5) [GitHub 레포 변경] 버튼: 같은 설치의 다른 저장소로 바꾸기 (본인이 접근 가능한 저장소만)
// ─────────────────────────────────────────────

/**
 * 설치가 지워졌거나(404) 정지된(403 + "suspended") 경우. 이 설치로는 더 이상 저장소를 볼 수 없다.
 * 403은 요청 한도에도 오므로, 원인이 분명하지 않은 403은 설치 문제로 보지 않고 일반 조회 실패로 안내한다.
 * 참고: getInstallation(앱 JWT GET /app/installations/{id})은 정지된 설치를 404/403이 아니라 200 +
 * suspended_at으로 돌려주므로, 정지는 보통 InstallationInfo.suspended로 먼저 걸러진다. 이 함수의
 * 403-suspended 분기는 설치 토큰을 발급하는 경로가 403을 줄 때를 대비한 fallback이다.
 */
function isInstallationGone(error: unknown): boolean {
  if (isRateLimited(error)) return false;
  const { status } = error as { status?: unknown };
  if (status === 404) return true;
  return status === 403 && /suspended/i.test(githubErrorMessage(error));
}

function reinstallRow(projectId: number): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buildCustomId(GITHUB_FEATURE, "reinstall", projectId))
      .setLabel("다른 계정의 저장소로 변경")
      .setStyle(ButtonStyle.Secondary),
  );
}

async function handleChange(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isButton()) return;

  if (!canManage(interaction)) {
    await interaction.reply({ content: NO_PERMISSION_MESSAGE, flags: MessageFlags.Ephemeral });
    return;
  }
  if (!isGithubConnectConfigured()) {
    await interaction.reply({
      content: "이 봇에는 GitHub App 설정이 없어요. 관리자에게 알려 주세요.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const { githubInstallationId: installationId, githubRepo: current } = project;
  if (installationId === null || current === null) {
    await interaction.reply({
      content: "아직 연결된 저장소가 없어요. 패널에서 [GitHub 연결]을 먼저 눌러 주세요.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  // 설치가 아직 살아 있는지 먼저 확인한다 (삭제·정지면 다른 계정으로 다시 연결하도록 안내).
  // 삭제는 getInstallation이 404로 던지고, 정지(Suspend)는 200 + suspended 플래그로 온다.
  let installation;
  try {
    installation = await getInstallation(installationId);
  } catch (error) {
    if (!isInstallationGone(error)) {
      console.error(`[github] 저장소 변경: GitHub 조회 실패 (project ${project.id}, installation ${installationId}, ${errorMessage(error)})`);
      await interaction
        .editReply({ content: "GitHub에서 설치 정보를 불러오지 못했어요. 잠시 후 다시 눌러 주세요.", components: [] })
        .catch(() => undefined);
      return;
    }
    console.warn(`[github] 저장소 변경: 설치를 찾을 수 없음 (project ${project.id}, installation ${installationId}, ${errorMessage(error)})`);
    // 404(삭제)뿐 아니라 fallback으로 403-suspended도 여기로 오므로 두 경우를 함께 안내한다.
    await interaction.editReply({
      content: `연결된 GitHub 앱 설치가 삭제됐거나 정지돼서 저장소를 불러올 수 없어요.\n아래 버튼을 눌러 다시 연결해 주세요.`,
      components: [reinstallRow(project.id)],
    });
    return;
  }
  if (installation.suspended) {
    console.warn(`[github] 저장소 변경: 설치가 정지됨 (project ${project.id}, installation ${installationId})`);
    await interaction.editReply({
      content: `연결된 GitHub 앱 설치가 정지돼서 저장소를 불러올 수 없어요.\nGitHub에서 정지를 해제하거나, 아래 버튼을 눌러 다시 연결해 주세요.`,
      components: [reinstallRow(project.id)],
    });
    return;
  }

  // 설치에 포함된 저장소라도 본인이 못 보는 비공개 저장소로는 바꾸지 못하게, GitHub 로그인으로 본인을 확인한다.
  // 로그인 뒤 접근 가능한 저장소만 골라 주고, 확인 코드까지 통과해야 저장한다 (handleCallback → presentRepoStep).
  try {
    await startRepoLoginFlow(interaction, project, installationId);
  } catch (error) {
    console.error(`[github] 저장소 변경: 로그인 안내 실패 (project ${project.id}, ${errorMessage(error)})`);
    await interaction
      .editReply({ content: "GitHub 로그인을 시작하지 못했어요. 잠시 후 패널에서 다시 시작해 주세요.", components: [] })
      .catch(() => undefined);
  }
}

// ─────────────────────────────────────────────
// 6) [다른 계정의 저장소로 변경] 버튼: 1)~4)를 다시 진행
// ─────────────────────────────────────────────
async function handleReinstall(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isButton()) return;

  if (!canManage(interaction)) {
    await interaction.update({ content: NO_PERMISSION_MESSAGE, components: [] });
    return;
  }
  if (!isGithubConnectConfigured()) {
    await interaction.update({ content: "이 봇에는 GitHub App 설정이 없어요. 관리자에게 알려 주세요.", components: [] });
    return;
  }

  // 5)의 안내 메시지를 설치 링크 안내로 바꾸고, 이후 단계도 이 메시지를 고쳐 가며 진행한다
  await interaction.deferUpdate();
  selections.delete(selectionKey(project.id, interaction.user.id));
  try {
    await startInstallFlow(interaction, project);
  } catch (error) {
    // 이미 deferUpdate 했으므로 라우터의 followUp만으로는 이 메시지가 정리되지 않는다
    console.error(`[github] 재설치 안내 실패 (project ${project.id}, ${errorMessage(error)})`);
    await interaction
      .editReply({ content: "GitHub 연결을 시작하지 못했어요. 잠시 후 패널에서 다시 시작해 주세요.", components: [] })
      .catch(() => undefined);
  }
}

// ─────────────────────────────────────────────
// 7) [GitHub 계정 연결] (github:account:<projectId>, 권한 필요 없음)
//    → GitHub 로그인만 해서 디스코드 사용자와 GitHub 계정을 잇는다 (이슈 담당자 지정용)
//    앱의 Callback URL은 하나라 3)과 같은 /github/callback으로 돌아오고, flow.kind로 구분한다
// ─────────────────────────────────────────────
async function saveUserLink(discordUserId: string, user: GithubUser): Promise<void> {
  const id = toBigIntId(discordUserId);
  await prisma.githubUserLink.upsert({
    where: { discordUserId: id },
    create: { discordUserId: id, githubUserId: user.id, githubLogin: user.login },
    update: { githubUserId: user.id, githubLogin: user.login, linkedAt: new Date() },
  });
}

/** 연결된 계정이 없을 때만 저장한다. 이미 연결된 다른 계정을 그대로 두었다면 그 계정의 아이디를 반환한다. */
async function saveUserLinkIfAbsent(discordUserId: string, user: GithubUser): Promise<string | null> {
  const id = toBigIntId(discordUserId);
  const existing = await prisma.githubUserLink.findUnique({ where: { discordUserId: id } });
  if (!existing) {
    await prisma.githubUserLink.upsert({
      where: { discordUserId: id },
      create: { discordUserId: id, githubUserId: user.id, githubLogin: user.login },
      update: {},
    });
    return null;
  }
  if (existing.githubUserId === user.id) return null;
  console.log(`[github] 기존 연결 계정 유지 (discord ${discordUserId}, 연결 ${existing.githubLogin}, 로그인 ${user.login})`);
  return existing.githubLogin;
}

/** 다른 도메인(이슈 등)의 안내 메시지에 붙이는 [GitHub 계정 연결] 버튼 */
export function githubAccountButton(projectId: number): ButtonBuilder {
  return new ButtonBuilder()
    .setCustomId(buildCustomId(GITHUB_FEATURE, "account", projectId))
    .setLabel("GitHub 계정 연결")
    .setStyle(ButtonStyle.Secondary);
}

/** 이미 계정을 연결한 사용자에게 붙이는 [GitHub 계정 변경] · [GitHub 연결 해제] 버튼 */
export function githubAccountManageButtons(projectId: number): ButtonBuilder[] {
  return [
    new ButtonBuilder()
      .setCustomId(buildCustomId(GITHUB_FEATURE, "account", projectId))
      .setLabel("GitHub 계정 변경")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(buildCustomId(GITHUB_FEATURE, "unlink", projectId))
      .setLabel("GitHub 연결 해제")
      .setStyle(ButtonStyle.Danger),
  ];
}

/** 패널 [GitHub 계정]: 알림 구독을 만들지 않고 연결된 계정을 보여 주고 연결·변경·해제 버튼을 띄운다 */
async function handleAccountInfo(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isButton()) return;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const link = await prisma.githubUserLink.findUnique({ where: { discordUserId: toBigIntId(interaction.user.id) } });
  await interaction.editReply({
    content: link
      ? `연결된 GitHub 계정: **${link.githubLogin}**\n이슈 담당자 지정과 등록한 알림에 사용하며, 모든 프로젝트에서 같은 계정을 사용해요.`
      : "연결된 GitHub 계정이 없어요. 계정을 연결하면 이슈 담당자 지정과 등록한 알림에 사용해요.",
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
      ...(link ? githubAccountManageButtons(project.id) : [githubAccountButton(project.id)]),
    )],
    allowedMentions: { parse: [] },
  });
}

async function handleAccountUnlink(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isButton()) return;
  const discordUserId = toBigIntId(interaction.user.id);
  const { count } = await prisma.githubUserLink.deleteMany({ where: { discordUserId } });
  if (count > 0) console.log(`[github] 계정 연결 해제 (discord ${interaction.user.id})`);
  await interaction.update({
    content: count > 0
      ? "GitHub 계정 연결을 해제했어요. 이슈 담당자 지정과 알림에서 이 계정을 더 이상 사용하지 않아요. 알림을 다시 받으려면 아래 버튼으로 GitHub 계정을 연결해 주세요. 알림 설정과 마지막 알림 시각은 유지돼요."
      : "연결된 GitHub 계정이 없어요. 아래 버튼으로 GitHub 계정을 연결해 주세요.",
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(githubAccountButton(project.id))],
  });
}

async function handleAccountLink(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isButton()) return;
  if (!isGithubConnectConfigured()) {
    await interaction.reply({ content: "이 봇에는 GitHub App 설정이 없어요. 관리자에게 알려 주세요.", flags: MessageFlags.Ephemeral });
    return;
  }

  // 버튼이 붙은 안내 메시지를 로그인 링크로 바꾸고, 로그인이 끝나면 이 메시지를 결과로 고친다
  await interaction.deferUpdate();
  const guildId = toStringId(project.guildId);
  await ensureGuild(guildId); // oauth_state의 FK
  const state = await createState("github_user", guildId, interaction.user.id);
  flows.set(state, { kind: "account", projectId: project.id, interaction, expiresAt: Date.now() + STATE_TTL_MS });

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setLabel("GitHub 로그인").setStyle(ButtonStyle.Link)
      .setURL(buildUserAuthorizeUrl(state, { selectAccount: true })),
  );
  await interaction.editReply({
    content: "아래 버튼으로 GitHub에 로그인하면 계정이 연결돼요. 이슈 담당자 지정과 등록한 알림에 사용하며, 모든 프로젝트에서 같은 계정을 사용해요.\n-# 링크는 10분 동안 쓸 수 있어요.",
    components: [row],
  });
}

async function finishAccountLink(res: Response, code: string, discordUserId: string, flow: Flow): Promise<void> {
  const { user } = await verifyUserInstallations(code);

  // 계정 연결도 로그인 링크만 넘겨받은 다른 사람이 가로챌 수 있으므로, 흐름을 시작한 사람이
  // 브라우저에 표시된 코드를 디스코드에서 입력해야만 저장한다 (저장소 연결과 같은 방식).
  const confirmCode = newConfirmCode();
  const confirmKey = selectionKey(flow.projectId, discordUserId);
  pendingConfirms.set(confirmKey, {
    kind: "account",
    code: confirmCode,
    attempts: 0,
    user,
    expiresAt: Date.now() + CONFIRM_TTL_MS,
  });
  try {
    await flow.interaction.editReply({
      content:
        "GitHub 로그인을 확인했어요. 브라우저 화면에 표시된 **확인 코드**를 아래 버튼으로 입력하면 계정이 연결돼요.\n-# 흐름을 시작한 본인만 입력할 수 있어요. 코드를 다른 사람에게 알려 주지 마세요.",
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(confirmButton(flow.projectId))],
    });
  } catch (editError) {
    pendingConfirms.delete(confirmKey);
    console.error(`[github] 계정 연결 확인 안내 실패 (project ${flow.projectId}): ${errorMessage(editError)}`);
    return sendFail(res, "디스코드 안내 메시지를 열 수 없어요. [GitHub 계정 연결]을 다시 눌러 주세요.");
  }
  sendResultPage(res, {
    success: true,
    title: "확인 코드",
    message: `디스코드로 돌아가 아래 코드를 입력하세요.  코드: ${confirmCode}  —  [GitHub 계정 연결]을 누른 본인만 입력하세요. 다른 사람에게 알려 주면 안 돼요.`,
  });
}

export async function handleGithubInteraction(
  interaction: RoutableInteraction,
  action: string,
  project: Project | null,
): Promise<void> {
  if (!project) return;
  if (action === "connect") await handleConnect(interaction, project);
  else if (action === "repo") await handleRepoSelect(interaction, project);
  else if (action === "search") await handleRepoSearch(interaction, project);
  else if (action === "searchSubmit") await handleRepoSearchSubmit(interaction, project);
  else if (action === "change") await handleChange(interaction, project);
  else if (action === "reinstall") await handleReinstall(interaction, project);
  else if (action === "accountInfo") await handleAccountInfo(interaction, project);
  else if (action === "account") await handleAccountLink(interaction, project);
  else if (action === "unlink") await handleAccountUnlink(interaction, project);
  else if (action === "confirm") await handleConfirm(interaction, project);
  else if (action === "confirmSubmit") await handleConfirmSubmit(interaction, project);
}
