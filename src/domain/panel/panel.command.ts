import {
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type Client,
} from "discord.js";
import { isPanelChannel, postPanel } from "./panel.service.js";

export const PANEL_COMMAND_NAME = "패널";

const command = new SlashCommandBuilder()
  .setName(PANEL_COMMAND_NAME)
  .setDescription("이 채널에 Wink 패널을 올려요")
  // 기본은 서버 관리 권한이 있는 사람만 보이고 쓸 수 있다 (서버 설정 → 연동에서 관리자가 바꿀 수 있음)
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .setContexts(InteractionContextType.Guild);

/** /패널 명령어를 디스코드에 등록한다. 같은 이름이면 덮어쓰고, 다른 명령어는 건드리지 않는다. */
export async function registerPanelCommand(client: Client<true>): Promise<void> {
  try {
    await client.application.commands.create(command);
  } catch (error) {
    console.error("[panel] /패널 명령어 등록 실패:", error instanceof Error ? error.message : error);
  }
}

export async function handlePanelCommand(interaction: ChatInputCommandInteraction): Promise<void> {
  try {
    const channel = interaction.inCachedGuild() ? interaction.channel : null;
    if (!channel || !isPanelChannel(channel)) {
      await interaction.reply({ content: "패널은 텍스트 채널에서만 올릴 수 있어요.", flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const result = await postPanel(channel);

    // 패널이 바로 보이므로 성공 응답은 지운다 (명령어에는 응답이 필수라 defer 후 삭제)
    if (result.kind === "created" || result.kind === "restored") {
      await interaction.deleteReply();
      return;
    }
    if (result.kind === "pending") {
      await interaction.editReply("이전 패널이 게시됐는지 확인 중이에요. 잠시 후 /패널을 다시 실행해 주세요.");
      return;
    }
    await interaction.editReply(
      result.kind === "exists"
        ? `이 채널에는 이미 패널이 있어요.\n${result.url}`
        : "Wink가 이 채널에 글을 쓸 수 없어요. 채널 보기·메시지 보내기·링크 첨부·메시지 기록 보기 권한을 확인해 주세요.",
    );
  } catch (error) {
    console.error(
      `[panel] /패널 처리 실패 (guild ${interaction.guildId}, channel ${interaction.channelId}):`,
      error instanceof Error ? error.message : error,
    );
    const reply = { content: "문제가 생겼어요. 다시 시도해 주세요.", flags: MessageFlags.Ephemeral } as const;
    await (interaction.deferred || interaction.replied ? interaction.editReply(reply.content) : interaction.reply(reply)).catch(
      () => undefined,
    );
  }
}
