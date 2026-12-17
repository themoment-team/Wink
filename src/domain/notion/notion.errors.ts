import { MessageFlags } from "discord.js";
import { registerHandler, type InteractionHandler } from "../../global/interaction/index.js";
import { MissingTaskTitlePropertyError, NotionApiError } from "./notion.client.js";

const privateReply = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] as [] } } as const;

export function notionFailureMessage(error: unknown): string {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (code === "P2022" || code === "P2021") {
    return "Wink 데이터베이스 업데이트가 필요해요. 봇 운영자에게 알려 주세요.";
  }
  if (error instanceof MissingTaskTitlePropertyError) {
    return "Notion 테스크 보드에서 제목 속성을 확인할 수 없어요. 보드 설정을 확인해 주세요.";
  }
  if (error instanceof NotionApiError) {
    if (error.status === 401) return "노션 인증이 만료됐어요. 패널의 노션 설정에서 다시 인증해 주세요.";
    if (error.status === 403 || error.status === 404) {
      return "Wink가 Notion 테스크 보드에 접근할 수 없어요. Notion 페이지와 데이터 소스의 연결 권한을 확인해 주세요.";
    }
    if (error.status === 429) return "노션 요청이 많아요. 잠시 후 다시 시도해 주세요.";
    if (error.code === "invalid_request_url" || error.code === "missing_version") {
      return "Wink의 노션 API 설정을 확인해 주세요.";
    }
  }
  return "노션 요청을 처리하지 못했어요. 잠시 후 다시 시도해 주세요.";
}

/** 태스크 핸들러의 Notion 오류를 로그에 남기고 사용자에게 원인별 안내를 보낸다. */
export function registerTaskHandler(feature: string, handler: InteractionHandler): void {
  registerHandler(feature, async (interaction, action, projectId, project) => {
    try {
      await handler(interaction, action, projectId, project);
    } catch (error) {
      const status = error instanceof NotionApiError ? ` status=${error.status}` : "";
      console.error(`[task] ${feature}:${action} 실패${status}:`, error instanceof Error ? error.name : "unknown error");
      const content = notionFailureMessage(error);
      try {
        if (interaction.deferred) {
          await interaction.editReply({ content, components: [] });
        } else if (interaction.replied) {
          await interaction.followUp({ ...privateReply, content });
        } else {
          await interaction.reply({ ...privateReply, content });
        }
      } catch {
        // Discord 응답 실패는 원래 오류를 덮어쓰지 않도록 삼킨다.
      }
    }
  });
}
