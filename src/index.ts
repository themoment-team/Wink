import "dotenv/config";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, Client, Events, GatewayIntentBits,
  MessageFlags, PermissionFlagsBits, escapeMarkdown,
} from "discord.js";
import { PrismaClient } from "./generated/prisma/client.js";
import { NotionClient } from "./notion.js";
import { NotionSetup } from "./notion-setup.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} 환경변수를 설정해 주세요.`);
  return value;
}

const redirectUri = new URL(required("NOTION_REDIRECT_URI"));
if (redirectUri.protocol !== "https:" || redirectUri.search || redirectUri.hash || redirectUri.username ||
    redirectUri.password || ["/notion/start", "/notion/pages"].includes(redirectUri.pathname)) {
  throw new Error("NOTION_REDIRECT_URI에 HTTPS 콜백 주소를 설정해 주세요.");
}
const key = Buffer.from(required("NOTION_ENCRYPTION_KEY"), "base64");
if (key.length !== 32) throw new Error("NOTION_ENCRYPTION_KEY에는 Base64로 인코딩한 32바이트 키가 필요합니다.");

const db = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: required("DATABASE_URL") }) });
const setup = new NotionSetup(
  new NotionClient(required("NOTION_CLIENT_ID"), required("NOTION_CLIENT_SECRET"), redirectUri, key),
  db,
);
const discordToken = required("DISCORD_TOKEN");
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
});
const disconnectPrompts = new Map<string, { project: string; actor: string; revision: string; expires: number }>();

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !message.inGuild() || message.content.trim() !== "!노션") return;
  try {
    const connection = await setup.connection(`${message.guildId}:${message.channelId}`);
    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("wink:notion:connect")
        .setLabel(connection ? "연결 변경" : "Notion 연결").setStyle(ButtonStyle.Primary),
    );
    if (connection) {
      buttons.addComponents(new ButtonBuilder().setCustomId("wink:notion:disconnect")
        .setLabel("연결 해제").setStyle(ButtonStyle.Secondary));
    }
    await message.reply({
      content: connection ? `연결된 Notion 페이지 · ${displayTitle(connection.project.notionPageTitle)}` :
        "이 채널에 연결된 Notion이 없어요.",
      components: [buttons],
      allowedMentions: { parse: [], repliedUser: false },
    });
  } catch (error) {
    console.error("Notion 패널을 보낼 수 없습니다.", error instanceof Error ? error.name : "");
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isButton() || !interaction.inGuild() || !interaction.customId.startsWith("wink:notion:")) return;
  const privateReply = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] as [] } } as const;
  try {
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      await interaction.reply({ ...privateReply, content: "서버 관리 권한이 필요해요." });
      return;
    }
    const project = `${interaction.guildId}:${interaction.channelId}`;
    const [, , action, promptId] = interaction.customId.split(":");
    if (action === "disconnect") {
      await interaction.deferReply(privateReply);
      const connection = await setup.connection(project);
      if (!connection) {
        await interaction.editReply("이 채널에 연결된 Notion이 없어요.");
        return;
      }
      const now = Date.now();
      for (const [id, prompt] of disconnectPrompts) {
        if (prompt.expires <= now) disconnectPrompts.delete(id);
      }
      const id = randomUUID();
      disconnectPrompts.set(id, {
        project, actor: interaction.user.id, revision: connection.revision, expires: now + 5 * 60_000,
      });
      const confirm = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`wink:notion:confirm:${id}`)
          .setLabel("연결 해제").setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`wink:notion:cancel:${id}`).setLabel("취소").setStyle(ButtonStyle.Secondary),
      );
      await interaction.editReply({
        content: `**이 채널의 Notion 연결을 해제할까요?**\n이 채널에서 **${displayTitle(connection.project.notionPageTitle)}** 연결을 끊어요. 기존 Notion 페이지와 테스크는 그대로 남아요.`,
        components: [confirm],
        allowedMentions: { parse: [] },
      });
    } else if (action === "confirm" || action === "cancel") {
      const prompt = promptId ? disconnectPrompts.get(promptId) : undefined;
      if (!promptId || !prompt || prompt.project !== project || prompt.actor !== interaction.user.id || prompt.expires <= Date.now()) {
        await interaction.update({ content: "해제 확인이 만료되었어요. Discord에서 다시 시작해 주세요.", components: [] });
        return;
      }
      disconnectPrompts.delete(promptId);
      if (action === "cancel") {
        await interaction.update({ content: "연결 해제를 취소했어요.", components: [] });
        return;
      }
      await interaction.deferUpdate();
      const disconnected = await setup.disconnect(project, prompt.revision);
      await interaction.editReply({
        content: disconnected ? "이 채널의 Notion 연결을 해제했어요." :
          "연결을 해제하지 못했어요. 현재 연결을 확인하고 다시 시도해 주세요.",
        components: [],
      });
    } else if (action === "connect") {
      await interaction.deferReply(privateReply);
      const connection = await setup.connection(project);
      const url = await setup.begin(interaction.guildId, interaction.channelId, connection?.revision ?? null);
      if (!url) {
        await interaction.editReply("템플릿 생성이 끝난 뒤 다시 시도해 주세요.");
        return;
      }
      const link = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setURL(url.href).setLabel("Notion에서 인증").setStyle(ButtonStyle.Link),
      );
      await interaction.editReply({
        content: connection ? "Notion에서 인증하고 새 페이지를 선택해 주세요. 변경 전 확인 화면이 열려요." :
          "Notion에서 인증하고 템플릿을 만들 페이지를 선택해 주세요.",
        components: [link],
      });
    }
  } catch (error) {
    console.error("Notion 버튼 처리 실패", error instanceof Error ? error.name : "");
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({ ...privateReply, content: "요청을 처리하지 못했어요. 다시 시도해 주세요." }).catch(() => {});
    } else if (interaction.deferred) {
      await interaction.editReply({ content: "요청을 처리하지 못했어요. 다시 시도해 주세요.", components: [] }).catch(() => {});
    }
  }
});

function displayTitle(title: string | null) {
  return escapeMarkdown((title ?? "제목 없음").replace(/\s+/g, " ").slice(0, 200));
}

const server = createServer((req, res) => void setup.handle(req, res));
server.listen(Number(process.env["PORT"] || 3000));
void client.login(discordToken).catch((error: unknown) => {
  console.error("Discord 로그인 실패", error instanceof Error ? error.name : "");
  server.close();
  client.destroy();
  process.exitCode = 1;
});
