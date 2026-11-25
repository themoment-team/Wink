import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PrismaClient } from "./generated/prisma/client.js";
import { NotionClient } from "./notion.js";

const lifetime = 10 * 60_000;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const nonce = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const cookieName = "__Host-wink-notion";
const workspaceName = (name?: string | null) => name?.trim() || "Notion 워크스페이스";

type AuthorizationNotice = {
  flowId: string;
  expiresAt: number;
  notify: (flowId: string, workspaceName: string) => Promise<void>;
};

export class NotionSetup {
  private readonly saving = new Set<string>();
  private readonly notices = new Map<string, AuthorizationNotice>();

  constructor(private readonly notion: NotionClient, private readonly db: PrismaClient) {}

  async connection(projectId: string) {
    return this.db.notionConnection.findUnique({
      where: { projectId },
      select: { revision: true, project: { select: { notionPageTitle: true } } },
    });
  }

  async begin(guildId: string, channelId: string, baseRevision: string | null, notify: AuthorizationNotice["notify"]) {
    const projectId = `${guildId}:${channelId}`;
    return this.withProjectLock(projectId, async () => {
      const ticket = nonce();
      const flowId = nonce();
      const expiresAt = Date.now() + lifetime;
      const begun = await this.db.$transaction(async (db) => {
        const connection = await db.notionConnection.findUnique({ where: { projectId } });
        if ((connection?.revision ?? null) !== baseRevision) return false;
        await db.project.upsert({ where: { id: projectId }, create: { id: projectId, guildId, channelId }, update: {} });
        await db.oAuthState.deleteMany({
          where: {
            OR: [{ projectId }, { expiresAt: { lte: new Date() }, projectId: { notIn: [...this.saving] } }],
          },
        });
        await db.oAuthState.create({
          data: { id: flowId, projectId, baseRevision, ticket: hash(ticket), expiresAt: new Date(expiresAt) },
        });
        return true;
      });
      if (!begun) return;
      for (const [id, notice] of this.notices) {
        if (notice.expiresAt <= Date.now()) this.notices.delete(id);
      }
      this.notices.set(projectId, { flowId, expiresAt, notify });
      const url = new URL("/notion/start", this.notion.redirectUri);
      url.searchParams.set("ticket", ticket);
      return { url, flowId };
    });
  }

  async pages(projectId: string, flowId: string, cursor?: string) {
    const context = await this.authorizedFlow(projectId, flowId);
    if (!context) return null;
    const { tokens } = context;
    return { ...await this.notion.pages(tokens.access_token, cursor), workspaceName: workspaceName(tokens.workspace_name) };
  }

  async selectPage(projectId: string, flowId: string, selectedPageId: string) {
    const pageId = selectedPageId.toLowerCase();
    if (!uuid.test(pageId)) return null;
    return await this.withProjectLock(projectId, async () => {
      const context = await this.authorizedFlow(projectId, flowId);
      if (!context) return null;
      const { flow, tokens } = context;
      const pageTitle = await this.notion.pageTitle(tokens.access_token, pageId);
      const result = await this.db.oAuthState.updateMany({
        where: { id: flowId, projectId, expiresAt: { gt: new Date() } },
        data: { pageId, pageTitle },
      });
      if (!result.count) return null;
      return { pageTitle, currentPageTitle: flow.project.notionPageTitle };
    }) ?? null;
  }

  async finish(projectId: string, flowId: string, selectedPageId: string) {
    const pageId = selectedPageId.toLowerCase();
    return await this.withProjectLock(projectId, async () => {
      const context = await this.authorizedFlow(projectId, flowId);
      if (!context) return null;
      const { flow, encryptedTokens, tokens } = context;
      if (flow.pageId !== pageId || !flow.pageTitle) return null;
      const pageTitle = flow.pageTitle;
      const project = flow.project;
      const samePage = project.notionPageId === pageId && project.connection?.workspaceId === tokens.workspace_id;
      const template = samePage && project.notionTemplateId && project.notionDatabaseId && project.notionDataSourceId ?
        {
          templatePageId: project.notionTemplateId, databaseId: project.notionDatabaseId,
          dataSourceId: project.notionDataSourceId,
        } : await this.notion.createTemplate(tokens.access_token, pageId, flowId);
      await this.db.$transaction(async (db) => {
        const consumed = await db.oAuthState.deleteMany({ where: { id: flowId, projectId, pageId } });
        const active = await db.notionConnection.findUnique({ where: { projectId } });
        if (!consumed.count || (active?.revision ?? null) !== flow.baseRevision) {
          throw new Error("연결이 변경되었습니다.");
        }
        const connection = { revision: flowId, workspaceId: tokens.workspace_id, encryptedTokens };
        await db.notionConnection.upsert({ where: { projectId }, create: { projectId, ...connection }, update: connection });
        await db.project.update({
          where: { id: projectId },
          data: {
            notionPageId: pageId, notionPageTitle: pageTitle, notionTemplateId: template.templatePageId,
            notionDatabaseId: template.databaseId, notionDataSourceId: template.dataSourceId,
          },
        });
      });
      return { pageTitle, templateUrl: `https://www.notion.so/${template.templatePageId.replaceAll("-", "")}` };
    }) ?? null;
  }

  async cancel(projectId: string, flowId: string) {
    return await this.withProjectLock(projectId, async () => {
      const removed = await this.db.oAuthState.deleteMany({ where: { id: flowId, projectId } });
      if (this.notices.get(projectId)?.flowId === flowId) this.notices.delete(projectId);
      return removed.count > 0;
    }) ?? false;
  }

  async disconnect(projectId: string, revision: string) {
    return await this.withProjectLock(projectId, async () => {
      const disconnected = await this.db.$transaction(async (db) => {
        const removed = await db.notionConnection.deleteMany({ where: { projectId, revision } });
        if (!removed.count) return false;
        await db.oAuthState.deleteMany({ where: { projectId } });
        await db.project.update({
          where: { id: projectId },
          data: {
            notionPageId: null, notionPageTitle: null, notionTemplateId: null,
            notionDatabaseId: null, notionDataSourceId: null,
          },
        });
        return true;
      });
      if (disconnected) this.notices.delete(projectId);
      return disconnected;
    }) ?? false;
  }

  async handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
      const url = new URL(req.url ?? "/", this.notion.redirectUri);
      if (req.method === "GET" && url.pathname === "/notion/start") {
        const state = nonce();
        const session = nonce();
        const result = await this.db.oAuthState.updateMany({
          where: { ticket: hash(url.searchParams.get("ticket") ?? ""), expiresAt: { gt: new Date() } },
          data: { ticket: null, state: hash(state), browser: hash(session) },
        });
        if (!result.count) return reply(res, 400, "연결 링크가 만료되었어요. Discord에서 다시 시작해 주세요.");
        setCookie(res, session, lifetime / 1000);
        return res.writeHead(303, { Location: this.notion.authorizationUrl(state).href }).end();
      }

      if (req.method !== "GET" || url.pathname !== this.notion.redirectUri.pathname) {
        return reply(res, 404, "페이지를 찾을 수 없어요.");
      }
      const browser = (req.headers.cookie ?? "").match(/(?:^|;\s*)__Host-wink-notion=([\w-]{43})(?:;|$)/)?.[1];
      const state = url.searchParams.get("state");
      if (!browser || !state) return reply(res, 400, "유효한 인증 요청이 없어요. Discord에서 다시 시작해 주세요.");
      const [flow] = await this.db.oAuthState.updateManyAndReturn({
        where: { state: hash(state), browser: hash(browser), expiresAt: { gt: new Date() } },
        data: { state: null, browser: null },
      });
      if (!flow) return reply(res, 400, "유효한 인증 요청이 없어요. Discord에서 다시 시작해 주세요.");
      setCookie(res, "", 0);

      const code = url.searchParams.get("code");
      if (!code || url.searchParams.has("error")) {
        await this.db.oAuthState.deleteMany({ where: { id: flow.id } });
        if (this.notices.get(flow.projectId)?.flowId === flow.id) this.notices.delete(flow.projectId);
        return reply(res, 400, "Notion 인증이 취소되었어요. Discord에서 다시 시작할 수 있어요.");
      }
      const tokens = await this.notion.exchange(code);
      const result = await this.db.oAuthState.updateMany({
        where: { id: flow.id, expiresAt: { gt: new Date() } },
        data: { encryptedTokens: this.notion.encrypt(tokens, flow.projectId), expiresAt: new Date(Date.now() + lifetime) },
      });
      if (!result.count) return reply(res, 409, "Discord에서 새 연결 요청을 시작해 주세요.");

      const notice = this.notices.get(flow.projectId);
      if (notice?.flowId === flow.id) {
        this.notices.delete(flow.projectId);
        await notice.notify(flow.id, workspaceName(tokens.workspace_name)).catch((error: unknown) => {
          console.error("Discord 페이지 선택 메뉴 전송 실패", error instanceof Error ? error.name : "UnknownError");
        });
      }
      return reply(res, 200, "<h1>Notion 인증 완료</h1><p>Discord로 돌아가 주세요.</p><p>페이지 선택 메뉴가 보이지 않으면 Discord에서 [페이지 목록]을 눌러 주세요.</p>");
    } catch (error) {
      console.error("Notion 설정 요청 실패", error instanceof Error ? error.name : "UnknownError");
      return reply(res, 502, "Notion 인증을 완료하지 못했어요. Discord에서 연결을 다시 시작해 주세요.");
    }
  }

  private async authorizedFlow(projectId: string, flowId: string) {
    const flow = await this.db.oAuthState.findFirst({
      where: { id: flowId, projectId, expiresAt: { gt: new Date() } },
      include: { project: { include: { connection: true } } },
    });
    const encryptedTokens = flow?.encryptedTokens;
    if (!flow || !encryptedTokens || (flow.project.connection?.revision ?? null) !== flow.baseRevision) return null;
    return { flow, encryptedTokens, tokens: this.notion.decrypt(encryptedTokens, projectId) };
  }

  private async withProjectLock<T>(projectId: string, run: () => Promise<T>) {
    if (this.saving.has(projectId)) return;
    this.saving.add(projectId);
    try {
      return await run();
    } finally {
      this.saving.delete(projectId);
    }
  }
}

function setCookie(res: ServerResponse, value: string, maxAge: number) {
  res.setHeader("Set-Cookie", `${cookieName}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`);
}

function reply(res: ServerResponse, status: number, content: string) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Wink · Notion</title><main>${content}</main></html>`);
}
