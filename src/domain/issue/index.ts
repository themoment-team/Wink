import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  escapeMarkdown,
} from "discord.js";
import type { Project } from "../../generated/prisma/client.js";
import { prisma } from "../../global/db/index.js";
import { buildCustomId, registerHandler, type RoutableInteraction } from "../../global/interaction/index.js";
import { toBigIntId } from "../../global/util/discordId.js";
import {
  ISSUE_TITLE_MAX_LENGTH,
  createIssue,
  isGithubConfigured,
  isGithubConnectConfigured,
  listIssues,
} from "../github/github.client.js";
import { githubAccountButton } from "../github/github.connect.js";

/**
 * 패널의 이슈 버튼 (서버 멤버 누구나 쓸 수 있다: 팀원 모두가 이슈를 만들고 보는 기능이라 권한을 따로 묻지 않는다)
 * - issue:create:<projectId> → 제목·본문 입력창 → issue:submit:<projectId> → 연결된 저장소에 이슈 생성
 *   누른 사람의 GitHub 계정이 연결돼 있으면 그 사람을 담당자로 지정한다.
 *   연결 안 돼 있으면 [GitHub 계정 연결] / [그냥 만들기](issue:skipLink:<projectId>)를 먼저 보여준다
 * - issue:list:<projectId>   → 열린 이슈 최근 5개를 누른 사람에게만 보여준다
 */
const ISSUE_FEATURE = "issue";
const TITLE_INPUT = "title";
const BODY_INPUT = "body";
/** 디스코드 입력창 최대 글자 수 */
const BODY_MAX_LENGTH = 4000;
/** 이슈 목록 한 줄에 보여줄 제목 길이 (디스코드 메시지는 2000자 제한) */
const LIST_TITLE_MAX_LENGTH = 60;

const privateReply = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] as [] } } as const;
const NOT_CONNECTED = "GitHub 저장소가 연결되지 않았어요. 패널에서 먼저 연결해 주세요.";
const NOT_CONFIGURED = "이 봇에는 GitHub App 설정이 없어요. 관리자에게 알려 주세요.";

/** 같은 project 레코드에서 설치 ID와 저장소를 함께 꺼낸다 (createIssue·listIssues 주석 참고) */
function connectedRepo(project: Project): { installationId: bigint; repo: string } | null {
  if (project.githubInstallationId == null || project.githubRepo == null) return null;
  return { installationId: project.githubInstallationId, repo: project.githubRepo };
}

/**
 * 메시지에 넣을 이슈 제목 처리. 제목은 외부인도 쓸 수 있으므로 링크를 만들 수 없게 한다.
 * - 제목은 링크 글자 밖에 둔다: 링크 글자에 주소가 섞이면 디스코드가 진짜 이슈 링크까지 무시한다
 * - escapeMarkdown은 대괄호를 건드리지 않고, 디스코드는 "\]"도 인정하지 않아
 *   "a](<https://evil.example>) [b" 같은 제목이 가짜 링크가 되므로 대괄호를 전각 문자로 바꾼다
 * - 제목 속 주소도 디스코드가 자동으로 링크로 만들므로 "://" 사이에 보이지 않는 문자(ZWSP)를 넣어 막는다
 */
function safeTitle(text: string): string {
  const noLinks = text.replaceAll("[", "［").replaceAll("]", "］").replaceAll("://", ":\u200b//");
  return escapeMarkdown(noLinks);
}

/** 여러 줄·긴 제목을 목록 한 줄에 맞게 줄인다 */
function shortTitle(title: string): string {
  const oneLine = title.replace(/\s+/g, " ").trim();
  const cut = oneLine.length > LIST_TITLE_MAX_LENGTH ? `${oneLine.slice(0, LIST_TITLE_MAX_LENGTH)}…` : oneLine;
  return safeTitle(cut);
}

/** GitHub 실패를 사용자 안내 문구로 바꾸고 로그를 남긴다 (응답 본문은 로그에 넣지 않는다) */
function githubFailure(error: unknown, stage: string, projectId: number): string {
  const { status, response } = error as { status?: unknown; response?: { headers?: Record<string, unknown> } };
  console.error(`[issue] ${stage} 실패 (project ${projectId}, ${typeof status === "number" ? `status=${status}` : error instanceof Error ? error.message : String(error)})`);

  // 요청 한도 초과도 403으로 오므로 권한 문제보다 먼저 구분한다 (github.connect.ts의 isInstallationGone과 같은 기준)
  const headers = response?.headers ?? {};
  const remaining = headers["x-ratelimit-remaining"];
  const rateLimited = status === 429 || headers["retry-after"] !== undefined || (status === 403 && (remaining === 0 || remaining === "0"));
  if (rateLimited) return "GitHub 요청이 많아요. 잠시 후 다시 시도해 주세요.";
  if (status === 401 || status === 403 || status === 404 || status === 410) {
    return "GitHub 저장소에 접근할 수 없어요. 패널의 [GitHub 설정]에서 연결을 확인해 주세요.";
  }
  return "GitHub 요청을 처리하지 못했어요. 잠시 후 다시 시도해 주세요.";
}

function findUserLink(discordUserId: string) {
  return prisma.githubUserLink.findUnique({ where: { discordUserId: toBigIntId(discordUserId) } });
}

// [이슈 생성] 버튼 → 입력창 (GitHub 계정이 연결 안 된 사람에게는 먼저 연결을 권한다)
async function handleCreate(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isButton()) return;
  if (!isGithubConfigured()) return void (await interaction.reply({ content: NOT_CONFIGURED, ...privateReply }));
  if (!connectedRepo(project)) return void (await interaction.reply({ content: NOT_CONNECTED, ...privateReply }));

  // 이슈를 만든 뒤에 연결하면 그 이슈에는 담당자가 빠지므로, 만들기 전에 묻는다
  if (isGithubConnectConfigured() && !(await findUserLink(interaction.user.id))) {
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      githubAccountButton(project.id),
      new ButtonBuilder()
        .setCustomId(buildCustomId(ISSUE_FEATURE, "skipLink", project.id))
        .setLabel("그냥 만들기")
        .setStyle(ButtonStyle.Secondary),
    );
    await interaction.reply({
      content: "GitHub 계정을 연결하면 이슈 담당자로 지정돼요.\n-# 연결한 뒤 [이슈 생성]을 다시 눌러 주세요.",
      components: [row],
      ...privateReply,
    });
    return;
  }
  await interaction.showModal(issueModal(project.id));
}

// [그냥 만들기] → 계정 연결 없이 입력창
async function handleSkipLink(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isButton()) return;
  await interaction.showModal(issueModal(project.id));
}

function issueModal(projectId: number): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(buildCustomId(ISSUE_FEATURE, "submit", projectId))
    .setTitle("이슈 생성")
    .addLabelComponents(
      new LabelBuilder()
        .setLabel("제목")
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId(TITLE_INPUT)
            .setStyle(TextInputStyle.Short)
            .setRequired(true)
            .setMaxLength(ISSUE_TITLE_MAX_LENGTH),
        ),
      new LabelBuilder()
        .setLabel("본문")
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId(BODY_INPUT)
            .setStyle(TextInputStyle.Paragraph)
            .setRequired(false)
            .setMaxLength(BODY_MAX_LENGTH),
        ),
    );
}

// 입력창 제출 → 이슈 생성
async function handleSubmit(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isModalSubmit()) return;
  if (!isGithubConfigured()) return void (await interaction.reply({ content: NOT_CONFIGURED, ...privateReply }));
  // 입력창을 띄운 뒤 저장소 연결이 바뀌었을 수 있어 다시 확인한다 (project는 라우터가 방금 조회한 값)
  const target = connectedRepo(project);
  if (!target) return void (await interaction.reply({ content: NOT_CONNECTED, ...privateReply }));

  const title = interaction.fields.getTextInputValue(TITLE_INPUT).trim();
  const body = interaction.fields.getTextInputValue(BODY_INPUT).trim();
  if (title.length === 0) return void (await interaction.reply({ content: "제목을 입력해 주세요.", ...privateReply }));

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const link = await findUserLink(interaction.user.id);

  let issue;
  try {
    issue = await createIssue(target.installationId, target.repo, title, body || undefined, link ? [link.githubLogin] : undefined);
  } catch (error) {
    await interaction.editReply({ content: githubFailure(error, "이슈 생성", project.id) });
    return;
  }
  console.log(`[issue] 이슈 생성 - project ${project.id}, ${target.repo}#${issue.number}`);

  const lines = [`이슈를 만들었어요: ${safeTitle(title)}`, `[#${issue.number} GitHub에서 보기](<${issue.url}>)`];
  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  if (link && issue.assignees.includes(link.githubLogin)) {
    lines.push(`-# 담당자: ${escapeMarkdown(link.githubLogin)}`);
  } else if (link) {
    lines.push(`-# 담당자 지정은 안 됐어요. **${escapeMarkdown(link.githubLogin)}**이 저장소 협업자가 아닐 수 있어요.`);
    // 다른 계정으로 잘못 연결했거나 GitHub 아이디가 바뀐 경우 다시 연결할 수 있게 한다
    if (isGithubConnectConfigured()) {
      lines.push("-# 다른 GitHub 계정을 쓰고 있다면 다시 연결해 주세요.");
      components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(githubAccountButton(project.id)));
    }
  }
  await interaction.editReply({ content: lines.join("\n"), components, allowedMentions: { parse: [] } });
}

// [이슈 조회] 버튼 → 열린 이슈 최근 5개
async function handleList(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isButton()) return;
  if (!isGithubConfigured()) return void (await interaction.reply({ content: NOT_CONFIGURED, ...privateReply }));
  const target = connectedRepo(project);
  if (!target) return void (await interaction.reply({ content: NOT_CONNECTED, ...privateReply }));

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const issues = await listIssues(target.installationId, target.repo);
    const content =
      issues.length === 0
        ? `**${escapeMarkdown(target.repo)}**에 열린 이슈가 없어요.`
        : [
            `**${escapeMarkdown(target.repo)}** 최근 이슈`,
            ...issues.map((issue) => `- [#${issue.number}](<${issue.url}>) ${shortTitle(issue.title)}`),
          ].join("\n");
    await interaction.editReply({ content, allowedMentions: { parse: [] } });
  } catch (error) {
    await interaction.editReply({ content: githubFailure(error, "이슈 조회", project.id) });
  }
}

registerHandler(ISSUE_FEATURE, async (interaction, action, _projectId, project) => {
  if (!project) return;
  if (action === "create") await handleCreate(interaction, project);
  else if (action === "skipLink") await handleSkipLink(interaction, project);
  else if (action === "submit") await handleSubmit(interaction, project);
  else if (action === "list") await handleList(interaction, project);
});
