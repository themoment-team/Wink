import {
  MessageFlags,
  type Interaction,
  type MessageComponentInteraction,
  type ModalSubmitInteraction,
} from "discord.js";
import { prisma } from "../db/index.js";
import type { Project } from "../../generated/prisma/client.js";

/**
 * 버튼 · 선택 메뉴 · 모달 제출 공통 라우터
 *
 * customId 규칙: "기능:동작:프로젝트ID"
 *   예) task:add:1, github:connect:1, notion:select:3
 *   프로젝트와 관계없는 경우 "기능:동작" 만 써도 된다.
 */

/** 라우터가 처리하는 인터랙션: 버튼, 선택 메뉴(모든 종류), 모달 제출 */
export type RoutableInteraction = MessageComponentInteraction | ModalSubmitInteraction;

export type InteractionHandler = (
  interaction: RoutableInteraction,
  action: string,
  /** customId에 프로젝트ID가 없으면 null */
  projectId: number | null,
  /** 라우터가 미리 조회하고 guild까지 확인한 project (projectId가 없으면 null) */
  project: Project | null,
) => Promise<void>;

const SEPARATOR = ":";
const CUSTOM_ID_MAX_LENGTH = 100; // 디스코드 제한
const FEATURE_PATTERN = /^[a-z0-9_-]+$/;
const ERROR_MESSAGE = "문제가 생겼어요. 다시 시도해 주세요.";
const PROJECT_NOT_FOUND_MESSAGE = "이 패널의 프로젝트를 찾을 수 없어요.";

const handlers = new Map<string, InteractionHandler>();

/**
 * 기능별 핸들러 등록. 각 담당자가 자기 domain 폴더에서 한 번 호출한다.
 *   registerHandler("task", async (interaction, action, projectId, project) => { ... })
 */
export function registerHandler(feature: string, handler: InteractionHandler): void {
  if (!FEATURE_PATTERN.test(feature)) {
    throw new Error(`기능 이름은 영소문자/숫자/_/- 만 쓸 수 있습니다: "${feature}"`);
  }
  if (handlers.has(feature)) {
    throw new Error(`"${feature}" 핸들러가 이미 등록되어 있습니다.`);
  }
  handlers.set(feature, handler);
}

/** customId 만들기: buildCustomId("task", "add", project.id) → "task:add:1" */
export function buildCustomId(feature: string, action: string, projectId?: number): string {
  const parts = projectId === undefined ? [feature, action] : [feature, action, projectId.toString()];
  if (parts.some((part) => part.length === 0 || part.includes(SEPARATOR))) {
    throw new Error(`customId 조각은 비어 있거나 "${SEPARATOR}"를 포함할 수 없습니다.`);
  }
  const customId = parts.join(SEPARATOR);
  if (customId.length > CUSTOM_ID_MAX_LENGTH) {
    throw new Error(`customId는 ${CUSTOM_ID_MAX_LENGTH}자를 넘을 수 없습니다: ${customId}`);
  }
  return customId;
}

export interface ParsedCustomId {
  feature: string;
  action: string;
  projectId: number | null;
}

/** 규칙에 맞지 않으면 null */
export function parseCustomId(customId: string): ParsedCustomId | null {
  const parts = customId.split(SEPARATOR);
  if (parts.length < 2 || parts.length > 3) return null;

  const [feature, action, rawProjectId] = parts as [string, string, string | undefined];
  if (!feature || !action) return null;

  if (rawProjectId === undefined) return { feature, action, projectId: null };
  if (!/^\d{1,19}$/.test(rawProjectId)) return null;
  const projectId = Number(rawProjectId);
  if (!Number.isSafeInteger(projectId)) return null;
  return { feature, action, projectId };
}

/** 누른 사람에게만 보이는 메시지로 응답 (이미 응답/defer 했으면 followUp) */
async function replyEphemeral(interaction: RoutableInteraction, content: string): Promise<void> {
  if (interaction.replied || interaction.deferred) {
    await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
  } else {
    await interaction.reply({ content, flags: MessageFlags.Ephemeral });
  }
}

/** 로그용 요약 (토큰·입력값 같은 민감한 내용은 넣지 않는다) */
function describe(interaction: RoutableInteraction, parsed: ParsedCustomId | null): string {
  return JSON.stringify({
    customId: interaction.customId,
    feature: parsed?.feature,
    action: parsed?.action,
    projectId: parsed?.projectId?.toString() ?? null,
    guildId: interaction.guildId,
    userId: interaction.user.id,
  });
}

function errorSummary(error: unknown): string {
  // error 객체 전체(요청 본문 등이 붙어 있을 수 있음) 대신 이름·메시지·스택만 남긴다
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
  return String(error);
}

/** index.ts의 interactionCreate 이벤트에서 호출 */
export async function handleInteraction(interaction: Interaction): Promise<void> {
  // 슬래시 명령어 등은 여기서 처리하지 않는다 → TODO(2번 담당): /패널 명령어 처리
  if (!interaction.isMessageComponent() && !interaction.isModalSubmit()) return;

  // 1) customId 파싱
  const parsed = parseCustomId(interaction.customId);
  if (!parsed) return; // 규칙에 맞지 않는 customId (예: collector가 직접 처리하는 것)는 무시

  // 3) 핸들러가 없으면 무시
  const handler = handlers.get(parsed.feature);
  if (!handler) return;

  try {
    // 2) projectId가 있으면 project 조회 + 지금 서버의 project인지 확인
    let project: Project | null = null;
    if (parsed.projectId !== null) {
      project = await prisma.project.findUnique({ where: { id: parsed.projectId } });
      const sameGuild =
        project !== null && interaction.guildId !== null && project.guildId.toString() === interaction.guildId;
      if (!sameGuild) {
        console.warn(`[interaction] 프로젝트가 없거나 다른 서버의 프로젝트입니다 ${describe(interaction, parsed)}`);
        await replyEphemeral(interaction, PROJECT_NOT_FOUND_MESSAGE);
        return;
      }
    }

    await handler(interaction, parsed.action, parsed.projectId, project);
  } catch (error) {
    // 4) 에러: 로그 남기고 누른 사람에게만 안내
    console.error(`[interaction] 핸들러 실행 중 오류 ${describe(interaction, parsed)}\n${errorSummary(error)}`);
    try {
      await replyEphemeral(interaction, ERROR_MESSAGE);
    } catch (replyError) {
      console.error(`[interaction] 오류 안내 메시지 전송 실패\n${errorSummary(replyError)}`);
    }
  }
}
