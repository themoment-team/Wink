import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  StringSelectMenuBuilder,
  type MessageComponentInteraction,
} from "discord.js";
import type { RequestHandler } from "express";
import type { Project } from "../../generated/prisma/client.js";
import { prisma } from "../../global/db/index.js";
import { buildCustomId, type RoutableInteraction } from "../../global/interaction/index.js";
import { consumeState, createState, sendResultPage } from "../../global/oauth/index.js";
import { ensureGuild } from "../guild/index.js";
import { isGithubConnected, refreshPanel } from "../panel/index.js";
import { getAppSlug, getInstallation, isGithubConfigured, listRepos } from "./github.client.js";

/**
 * GitHub 저장소 연결 흐름
 *
 * 1) 패널 [GitHub 연결] (github:connect:<projectId>)
 *    → state 생성, 누른 사람에게만 [GitHub에서 설치하기] 링크 안내
 * 2) GitHub에서 앱 설치 → GitHub가 Setup URL(/github/setup?installation_id&setup_action&state)로 보냄
 *    → state 확인, project.githubInstallationId 저장, 1)의 안내 메시지를 저장소 선택 메뉴로 바꿈
 *      (저장소가 1개면 선택 없이 바로 연결)
 * 3) 저장소 선택 (github:repo:<projectId>) → project.githubRepo 저장, 패널 다시 그리기
 *
 * 2)에서 1)의 안내 메시지를 고치려면 버튼 interaction이 필요해서 state별로 메모리에 들고 있는다.
 * 디스코드 interaction 토큰은 15분, state는 10분 유효하므로 state가 살아 있는 동안은 항상 고칠 수 있다.
 * 봇이 재시작되면 메모리가 비므로 설치 완료 페이지에서 "다시 눌러 달라"고 안내한다.
 */

export const GITHUB_FEATURE = "github";
const STATE_TTL_MS = 10 * 60 * 1000;
/** 디스코드 선택 메뉴 옵션 최대 개수 */
const SELECT_MAX_OPTIONS = 25;

interface PendingInstall {
  projectId: number;
  interaction: MessageComponentInteraction;
  expiresAt: number;
}

const pendingInstalls = new Map<string, PendingInstall>();

function takePending(state: string): PendingInstall | null {
  const now = Date.now();
  for (const [key, value] of pendingInstalls) {
    if (value.expiresAt <= now) pendingInstalls.delete(key);
  }
  const pending = pendingInstalls.get(state) ?? null;
  pendingInstalls.delete(state);
  return pending;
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

async function replyEphemeral(interaction: RoutableInteraction, content: string): Promise<void> {
  await interaction.reply({ content, flags: MessageFlags.Ephemeral });
}

// ─────────────────────────────────────────────
// 1) [GitHub 연결] 버튼
// ─────────────────────────────────────────────
async function handleConnect(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isButton()) return;
  if (!interaction.guildId) return;

  if (!isGithubConfigured()) {
    await replyEphemeral(interaction, "이 봇에는 GitHub App 설정이 없어요. 관리자에게 알려 주세요.");
    return;
  }
  if (isGithubConnected(project)) {
    await replyEphemeral(interaction, `이미 \`${project.githubRepo}\` 저장소가 연결되어 있어요.`);
    return;
  }

  // 시간이 걸릴 수 있는 GitHub 요청 전에 먼저 응답을 예약한다 (3초 제한)
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const slug = await getAppSlug();
  await ensureGuild(interaction.guildId); // oauth_state의 FK
  const state = await createState("github_install", interaction.guildId, interaction.user.id);
  pendingInstalls.set(state, { projectId: project.id, interaction, expiresAt: Date.now() + STATE_TTL_MS });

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
// 2) GitHub Setup URL 콜백
// ─────────────────────────────────────────────
function repoSelectRow(projectId: number, repos: string[]): ActionRowBuilder<StringSelectMenuBuilder> {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(buildCustomId(GITHUB_FEATURE, "repo", projectId))
    .setPlaceholder("이슈를 만들 저장소를 골라 주세요")
    .addOptions(
      repos.slice(0, SELECT_MAX_OPTIONS).map((fullName) => ({
        label: repoName(fullName).slice(0, 100),
        description: fullName.slice(0, 100),
        value: fullName,
      })),
    );
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
}

/** 저장소를 project에 연결하고 패널을 다시 그린다 */
async function connectRepo(interaction: MessageComponentInteraction, projectId: number, fullName: string): Promise<void> {
  await prisma.project.update({ where: { id: projectId }, data: { githubRepo: fullName } });
  await refreshPanel(interaction.client, projectId);
  console.log(`[github] 저장소 연결 (project ${projectId}, repo ${fullName})`);
}

export const handleSetup: RequestHandler = async (req, res) => {
  const { installation_id: rawInstallationId, setup_action: setupAction, state: rawState } = req.query;

  // 조직 멤버가 설치를 "요청"만 한 경우: 조직 관리자가 승인해야 설치된다 (installation_id 없음)
  if (setupAction === "request") {
    sendResultPage(res, {
      success: true,
      title: "설치 요청 완료",
      message: "조직 관리자가 승인하면 디스코드에서 [GitHub 연결]을 다시 눌러 주세요.",
    });
    return;
  }

  const consumed = await consumeState(rawState, "github_install");
  const pending = typeof rawState === "string" ? takePending(rawState) : null;
  if (!consumed) {
    sendResultPage(res, {
      success: false,
      title: "연결 실패",
      message: "링크가 만료됐어요. 디스코드에서 [GitHub 연결]을 다시 눌러 주세요.",
    });
    return;
  }
  if (!pending) {
    // 봇이 재시작되어 안내 메시지를 잃어버린 경우
    sendResultPage(res, {
      success: false,
      title: "다시 시도해 주세요",
      message: "앱 설치는 끝났어요. 디스코드에서 [GitHub 연결]을 한 번 더 눌러 주세요.",
    });
    return;
  }

  if (typeof rawInstallationId !== "string" || !/^\d{1,19}$/.test(rawInstallationId)) {
    sendResultPage(res, { success: false, title: "연결 실패", message: "GitHub 설치 정보가 올바르지 않아요." });
    return;
  }
  const installationId = BigInt(rawInstallationId);

  // 이 앱의 설치인지 GitHub에 확인한다 (아니면 404 → 에러 핸들러)
  const installation = await getInstallation(installationId);

  const project = await prisma.project.findUnique({ where: { id: pending.projectId } });
  if (!project || project.guildId.toString() !== consumed.guildId) {
    sendResultPage(res, { success: false, title: "연결 실패", message: "패널을 찾을 수 없어요. 패널을 다시 올려 주세요." });
    return;
  }

  await prisma.project.update({
    where: { id: project.id },
    data: { githubInstallationId: installationId, githubRepo: null },
  });

  const repos = await listRepos(installationId);
  const { interaction } = pending;
  const head = `✅ **${installation.accountLogin}**에 앱을 설치했어요.`;
  const addRepoLink = `찾는 저장소가 없나요? [GitHub 앱 설정에서 저장소 추가](<${installation.settingsUrl}>)`;

  try {
    if (repos.length === 0) {
      await interaction.editReply({
        content: `${head}\n선택된 저장소가 없어요. ${addRepoLink} 후 [GitHub 연결]을 다시 눌러 주세요.`,
        components: [],
      });
    } else if (repos.length === 1) {
      const only = repos[0]!;
      await connectRepo(interaction, project.id, only);
      await interaction.editReply({
        content: `${head}\n✅ **${only}** 저장소를 연결했어요. 이제 패널에서 이슈를 만들 수 있어요.`,
        components: [],
      });
    } else {
      const overflow = repos.length > SELECT_MAX_OPTIONS ? `\n-# 저장소가 많아 앞의 ${SELECT_MAX_OPTIONS}개만 보여요.` : "";
      await interaction.editReply({
        content: `${head} 이 패널에서 이슈를 만들 저장소를 골라 주세요.\n-# ${addRepoLink}${overflow}`,
        components: [repoSelectRow(project.id, repos)],
      });
    }
  } catch (error) {
    // 안내 메시지를 사용자가 닫았거나 토큰이 만료된 경우. 저장소가 1개면 연결은 이미 됐다
    console.error(`[github] 디스코드 안내 메시지 수정 실패 (project ${project.id}):`, errorMessage(error));
  }

  sendResultPage(res, { success: true, title: "GitHub 연결 완료", message: "디스코드로 돌아가세요." });
};

// ─────────────────────────────────────────────
// 3) 저장소 선택
// ─────────────────────────────────────────────
async function handleRepoSelect(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isStringSelectMenu()) return;

  const installationId = project.githubInstallationId;
  const chosen = interaction.values[0];
  if (installationId === null || !chosen) {
    await interaction.update({ content: "연결 정보가 없어요. [GitHub 연결]을 다시 눌러 주세요.", components: [] });
    return;
  }

  await interaction.deferUpdate();
  // 선택지를 그대로 믿지 않고, 이 설치가 실제로 접근할 수 있는 저장소인지 다시 확인한다
  const repos = await listRepos(installationId);
  if (!repos.includes(chosen)) {
    await interaction.editReply({
      content: `\`${chosen}\` 저장소에 앱 권한이 없어요. [GitHub 연결]을 다시 눌러 주세요.`,
      components: [],
    });
    return;
  }

  await connectRepo(interaction, project.id, chosen);
  await interaction.editReply({
    content: `✅ **${chosen}** 저장소를 연결했어요. 이제 패널에서 이슈를 만들 수 있어요.`,
    components: [],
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
}
