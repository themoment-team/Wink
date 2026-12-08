import {
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  escapeMarkdown,
} from "discord.js";
import type { Project } from "../../generated/prisma/client.js";
import { buildCustomId, registerHandler, type RoutableInteraction } from "../../global/interaction/index.js";
import {
  ISSUE_TITLE_MAX_LENGTH,
  createIssue,
  isGithubConfigured,
  listIssues,
} from "../github/github.client.js";

/**
 * 패널의 이슈 버튼
 * - issue:create:<projectId> → 제목·본문 입력창 → issue:submit:<projectId> → 연결된 저장소에 이슈 생성
 * - issue:list:<projectId>   → 열린 이슈 최근 5개를 누른 사람에게만 보여준다
 */
const ISSUE_FEATURE = "issue";
const TITLE_INPUT = "title";
const BODY_INPUT = "body";
/** 디스코드 입력창 최대 글자 수 */
const BODY_MAX_LENGTH = 4000;

const privateReply = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] as [] } } as const;
const NOT_CONNECTED = "GitHub 저장소가 연결되지 않았어요. 패널에서 먼저 연결해 주세요.";
const NOT_CONFIGURED = "이 봇에는 GitHub App 설정이 없어요. 관리자에게 알려 주세요.";

/** 같은 project 레코드에서 설치 ID와 저장소를 함께 꺼낸다 (createIssue·listIssues 주석 참고) */
function connectedRepo(project: Project): { installationId: bigint; repo: string } | null {
  if (project.githubInstallationId == null || project.githubRepo == null) return null;
  return { installationId: project.githubInstallationId, repo: project.githubRepo };
}

/** GitHub 실패를 사용자 안내 문구로 바꾸고 로그를 남긴다 (응답 본문은 로그에 넣지 않는다) */
function githubFailure(error: unknown, stage: string, projectId: number): string {
  const status = (error as { status?: unknown }).status;
  console.error(`[issue] ${stage} 실패 (project ${projectId}, ${typeof status === "number" ? `status=${status}` : error instanceof Error ? error.message : String(error)})`);
  if (status === 401 || status === 403 || status === 404 || status === 410) {
    return "GitHub 저장소에 접근할 수 없어요. 패널의 [GitHub 설정]에서 연결을 확인해 주세요.";
  }
  return "GitHub 요청을 처리하지 못했어요. 잠시 후 다시 시도해 주세요.";
}

// [이슈 생성] 버튼 → 입력창
async function handleCreate(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isButton()) return;
  if (!isGithubConfigured()) return void (await interaction.reply({ content: NOT_CONFIGURED, ...privateReply }));
  if (!connectedRepo(project)) return void (await interaction.reply({ content: NOT_CONNECTED, ...privateReply }));

  const modal = new ModalBuilder()
    .setCustomId(buildCustomId(ISSUE_FEATURE, "submit", project.id))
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
  await interaction.showModal(modal);
}

// 입력창 제출 → 이슈 생성
async function handleSubmit(interaction: RoutableInteraction, project: Project): Promise<void> {
  if (!interaction.isModalSubmit()) return;
  // 입력창을 띄운 뒤 저장소 연결이 바뀌었을 수 있어 다시 확인한다 (project는 라우터가 방금 조회한 값)
  const target = connectedRepo(project);
  if (!target) return void (await interaction.reply({ content: NOT_CONNECTED, ...privateReply }));

  const title = interaction.fields.getTextInputValue(TITLE_INPUT).trim();
  const body = interaction.fields.getTextInputValue(BODY_INPUT).trim();
  if (title.length === 0) return void (await interaction.reply({ content: "제목을 입력해 주세요.", ...privateReply }));

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const issue = await createIssue(target.installationId, target.repo, title, body || undefined);
    console.log(`[issue] 이슈 생성 - project ${project.id}, ${target.repo}#${issue.number}`);
    await interaction.editReply({
      content: `이슈를 만들었어요: [#${issue.number} ${escapeMarkdown(title)}](<${issue.url}>)`,
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    await interaction.editReply({ content: githubFailure(error, "이슈 생성", project.id) });
  }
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
            ...issues.map((issue) => `- [#${issue.number} ${escapeMarkdown(issue.title)}](<${issue.url}>)`),
          ].join("\n");
    await interaction.editReply({ content, allowedMentions: { parse: [] } });
  } catch (error) {
    await interaction.editReply({ content: githubFailure(error, "이슈 조회", project.id) });
  }
}

registerHandler(ISSUE_FEATURE, async (interaction, action, _projectId, project) => {
  if (!project) return;
  if (action === "create") await handleCreate(interaction, project);
  else if (action === "submit") await handleSubmit(interaction, project);
  else if (action === "list") await handleList(interaction, project);
});
