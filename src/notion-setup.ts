import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PrismaClient } from "./generated/prisma/client.js";
import { NotionClient } from "./notion.js";

const lifetime = 15 * 60_000;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const nonce = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const cookieName = "__Host-wink-notion";

export class NotionSetup {
  private readonly saving = new Set<string>();

  constructor(private readonly notion: NotionClient, private readonly db: PrismaClient) {}

  async connection(projectId: string) {
    return this.db.notionConnection.findUnique({
      where: { projectId },
      select: { revision: true, project: { select: { notionPageTitle: true } } },
    });
  }

  async begin(guildId: string, channelId: string, baseRevision: string | null) {
    const projectId = `${guildId}:${channelId}`;
    if (this.saving.has(projectId)) return;
    const ticket = nonce();
    this.saving.add(projectId);
    try {
      await this.db.$transaction(async (db) => {
        await db.project.upsert({ where: { id: projectId }, create: { id: projectId, guildId, channelId }, update: {} });
        await db.oAuthState.deleteMany({
          where: { OR: [{ projectId }, { expiresAt: { lte: new Date() }, projectId: { notIn: [...this.saving] } }] },
        });
        await db.oAuthState.create({
          data: { id: nonce(), projectId, baseRevision, ticket: hash(ticket), expiresAt: new Date(Date.now() + lifetime) },
        });
      });
    } finally {
      this.saving.delete(projectId);
    }
    const url = new URL("/notion/start", this.notion.redirectUri);
    url.searchParams.set("ticket", ticket);
    return url;
  }

  async disconnect(projectId: string, revision: string) {
    if (this.saving.has(projectId)) return false;
    this.saving.add(projectId);
    try {
      return await this.db.$transaction(async (db) => {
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
    } finally {
      this.saving.delete(projectId);
    }
  }

  async handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; form-action 'self'; frame-ancestors 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
      const url = new URL(req.url ?? "/", this.notion.redirectUri);
      const browser = (req.headers.cookie ?? "").match(/(?:^|;\s*)__Host-wink-notion=([\w-]{43})(?:;|$)/)?.[1];
      if (req.method === "GET" && url.pathname === "/notion/start") {
        const state = nonce();
        const session = nonce();
        const result = await this.db.oAuthState.updateMany({
          where: { ticket: hash(url.searchParams.get("ticket") ?? ""), expiresAt: { gt: new Date() } },
          data: { ticket: null, state: hash(state), browser: hash(session) },
        });
        if (!result.count) return reply(res, 400, "연결 링크가 만료되었어요. Discord에서 다시 시작해 주세요.");
        setCookie(res, session, lifetime / 1000);
        return redirect(res, this.notion.authorizationUrl(state).href);
      }

      if (req.method === "GET" && url.pathname === this.notion.redirectUri.pathname) {
        const [flow] = await this.db.oAuthState.updateManyAndReturn({
          where: { state: hash(url.searchParams.get("state") ?? ""), browser: hash(browser ?? ""), expiresAt: { gt: new Date() } },
          data: { state: null },
        });
        if (!flow) return reply(res, 400, "유효한 인증 요청이 없어요. Discord에서 다시 시작해 주세요.");
        const code = url.searchParams.get("code");
        if (!code || url.searchParams.has("error")) {
          await this.db.oAuthState.deleteMany({ where: { id: flow.id } });
          setCookie(res, "", 0);
          return reply(res, 400, "Notion 인증이 취소되었어요.");
        }
        const tokens = await this.notion.exchange(code);
        const session = nonce();
        const result = await this.db.oAuthState.updateMany({
          where: { id: flow.id, expiresAt: { gt: new Date() } },
          data: { encryptedTokens: this.notion.encrypt(tokens, flow.projectId), browser: hash(session), expiresAt: new Date(Date.now() + lifetime) },
        });
        if (!result.count) return reply(res, 409, "Discord에서 새 연결 요청을 시작해 주세요.");
        setCookie(res, session, lifetime / 1000);
        return redirect(res, "/notion/pages");
      }

      if (url.pathname !== "/notion/pages") return reply(res, 404, "페이지를 찾을 수 없어요.");
      const flow = await this.db.oAuthState.findFirst({
        where: { browser: hash(browser ?? ""), encryptedTokens: { not: null }, expiresAt: { gt: new Date() } },
      });
      if (!flow?.encryptedTokens) return reply(res, 401, "세션이 만료되었어요. Discord에서 다시 시작해 주세요.");
      const encryptedTokens = flow.encryptedTokens;
      const tokens = this.notion.decrypt(encryptedTokens, flow.projectId);

      if (req.method === "GET") {
        const result = await this.notion.pages(tokens.access_token, url.searchParams.get("cursor") ?? undefined);
        const options = result.pages.map((page) =>
          `<option value="${escapeHtml(page.id)}">${escapeHtml(page.title)}</option>`).join("");
        const form = options ? `<form method="post" action="/notion/pages"><label>Notion 페이지
          <select name="page" required>${options}</select></label> <button>${flow.baseRevision ? "다음" : "템플릿 만들기"}</button></form>` :
          "<p>선택할 수 있는 페이지가 없어요. Notion에서 페이지를 공유한 후 새로고침해 주세요.</p>";
        const next = result.cursor ? `<p><a href="/notion/pages?cursor=${encodeURIComponent(result.cursor)}">다음 페이지</a></p>` : "";
        return reply(res, 200, `<h1>템플릿을 만들 페이지 선택</h1>${form}${next}`);
      }

      if (req.method !== "POST") return reply(res, 405, "지원하지 않는 요청이에요.");
      if (req.headers.origin !== this.notion.redirectUri.origin ||
          req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") {
        return reply(res, 403, "페이지 선택 화면에서 다시 시도해 주세요.");
      }
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1024) return reply(res, 413, "요청이 너무 커요.");
      }
      const form = new URLSearchParams(body);
      const projectId = flow.projectId;
      if (this.saving.has(projectId)) return reply(res, 409, "템플릿을 생성 중이에요.");
      this.saving.add(projectId);
      try {
        if (form.get("action") === "cancel") {
          await this.db.oAuthState.deleteMany({ where: { id: flow.id } });
          setCookie(res, "", 0);
          return reply(res, 200, "연결 변경을 취소했어요. Discord로 돌아가 주세요.");
        }
        const pageId = form.get("page")?.toLowerCase();
        if (!pageId || !uuid.test(pageId)) return reply(res, 400, "올바른 Notion 페이지를 선택해 주세요.");
        const current = await this.db.project.findUnique({ where: { id: projectId }, include: { connection: true } });
        const pending = await this.db.oAuthState.findUnique({ where: { id: flow.id } });
        if (!current || !pending || pending.expiresAt <= new Date() ||
            (current.connection?.revision ?? null) !== flow.baseRevision) {
          return reply(res, 409, "연결 요청이 만료되었거나 변경되었어요. Discord에서 다시 시작해 주세요.");
        }
        const confirming = form.get("action") === "confirm";
        if (confirming && (!flow.baseRevision || pending.pageId !== pageId || !pending.pageTitle)) {
          return reply(res, 409, '페이지를 <a href="/notion/pages">다시 선택</a>해 주세요.');
        }
        const pageTitle = confirming && pending.pageTitle ? pending.pageTitle :
          await this.notion.pageTitle(tokens.access_token, pageId);
        if (flow.baseRevision && !confirming) {
          await this.db.oAuthState.update({ where: { id: flow.id }, data: { pageId, pageTitle } });
          return reply(res, 200, `<h1>Notion 연결을 변경할까요?</h1>
            <p>현재 연결은 <strong>${escapeHtml(current.notionPageTitle ?? "제목 없음")}</strong>, 새 연결은 <strong>${escapeHtml(pageTitle)}</strong>이에요.</p>
            <p>새 페이지에 DG 태스크 양식이 준비되면 이 채널의 연결이 바뀌어요.</p>
            <form method="post" action="/notion/pages">
              <input type="hidden" name="page" value="${escapeHtml(pageId)}">
              <button name="action" value="confirm">변경하기</button>
              <button name="action" value="cancel">취소</button>
            </form>`);
        }
        const samePage = current.notionPageId === pageId && current.connection?.workspaceId === tokens.workspace_id;
        const template = samePage && current.notionTemplateId && current.notionDatabaseId && current.notionDataSourceId ?
          { templatePageId: current.notionTemplateId, databaseId: current.notionDatabaseId, dataSourceId: current.notionDataSourceId } :
          await this.notion.createTemplate(tokens.access_token, pageId, flow.id);
        await this.db.$transaction(async (db) => {
          const consumed = await db.oAuthState.deleteMany({ where: { id: flow.id } });
          const active = await db.notionConnection.findUnique({ where: { projectId } });
          if (!consumed.count || (active?.revision ?? null) !== flow.baseRevision) {
            throw new Error("연결이 변경되었습니다.");
          }
          const connection = { revision: flow.id, workspaceId: tokens.workspace_id, encryptedTokens };
          await db.notionConnection.upsert({ where: { projectId }, create: { projectId, ...connection }, update: connection });
          await db.project.update({
            where: { id: projectId },
            data: {
              notionPageId: pageId, notionPageTitle: pageTitle, notionTemplateId: template.templatePageId,
              notionDatabaseId: template.databaseId, notionDataSourceId: template.dataSourceId,
            },
          });
        });
      } finally {
        this.saving.delete(projectId);
      }
      setCookie(res, "", 0);
      return reply(res, 200, "<h1>Notion 연결 완료</h1><p>템플릿이 준비됐어요. Discord로 돌아가 주세요.</p>");
    } catch (error) {
      console.error("Notion 설정 요청 실패", error instanceof Error ? error.name : "UnknownError");
      return reply(res, 502, 'Notion 설정을 완료하지 못했어요. <a href="/notion/pages">페이지 선택</a>에서 다시 시도하거나 Discord에서 연결을 시작해 주세요.');
    }
  }

}

function setCookie(res: ServerResponse, value: string, maxAge: number) {
  res.setHeader("Set-Cookie", `${cookieName}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`);
}

function redirect(res: ServerResponse, location: string) {
  res.writeHead(303, { Location: location }).end();
}

function reply(res: ServerResponse, status: number, content: string) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Wink · Notion</title><main>${content}</main></html>`);
}

function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
