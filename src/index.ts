import "dotenv/config";
import { createServer } from "node:http";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { Client, GatewayIntentBits } from "discord.js";
import { PrismaClient } from "./generated/prisma/client.js";
import { registerNotionInteractions } from "./notion-interactions.js";
import { NotionSetup } from "./notion-setup.js";
import { NotionClient } from "./notion.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} 환경변수를 설정해 주세요.`);
  return value;
}

const redirectUri = new URL(required("NOTION_REDIRECT_URI"));
if (redirectUri.protocol !== "https:" || redirectUri.search || redirectUri.hash || redirectUri.username ||
    redirectUri.password || redirectUri.pathname === "/notion/start") {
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
const client = new Client({ intents: [GatewayIntentBits.Guilds] });
registerNotionInteractions(client, setup);

const server = createServer((req, res) => void setup.handle(req, res));
server.listen(Number(process.env["PORT"] || 3000));
void client.login(discordToken).catch((error: unknown) => {
  console.error("Discord 로그인 실패", error instanceof Error ? error.name : "");
  server.close();
  client.destroy();
  process.exitCode = 1;
});
