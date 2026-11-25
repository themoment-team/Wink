import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export type Tokens = {
  access_token: string;
  refresh_token?: string | null;
  workspace_id: string;
  workspace_name?: string | null;
  bot_id: string;
};

type Page = {
  id: string;
  parent?: { type: string; page_id?: string };
  properties: Record<string, { type: string; title?: { plain_text: string }[] }>;
};

const templateTitle = "DG 태스크 복사본";
const decisionOptions = [
  "결정 전 (논의가 안됨)",
  "결정 완료 (아무 작업 X)",
  "결정 완료 (이슈화가 됐음)",
  "결정 완료 (진행중)",
];
const guide = [
  "회의하고자 하는 테스크들을 정리해놓은 문서입니다.",
  "해당 문서에 테스크 기록 → 회의 → 기능 확정 / 보류 / 거절 여부 결정 → 확정 시 깃허브 이슈 생성 → 프로젝트 보드에서 일정 정하기",
  "결정 전 (논의가 안됨) : 논의가 되지 않은 테스크입니다.",
  "결정 완료 (아무 작업 X) : 확정만 되고, 아무런 작업이 진행되지 않은 테스크입니다. 빠르게 담당자 배정 및 일정을 정해주세요.",
  "결정 완료 (이슈화가 됐음) : 논의를 마치고 깃허브에 세부 사항을 포함하여 이슈가 만들어진 테스크입니다.",
  "결정 완료 (진행중) : 깃허브 리포지토리가 존재하지 않아(ex. DG 디자인) 논의를 마치고 이슈 없이 진행중인 테스크입니다.",
];
const richText = (content: string) => [{ type: "text", text: { content } }];
const paragraph = (content: string) => ({ type: "paragraph", paragraph: { rich_text: richText(content) } });

function pageTitle(page: Page) {
  return Object.values(page.properties).find((property) => property.type === "title")
    ?.title?.map((part) => part.plain_text).join("") || "제목 없음";
}

export class NotionClient {
  constructor(
    private readonly clientId: string,
    private readonly secret: string,
    readonly redirectUri: URL,
    private readonly key: Buffer,
  ) {}

  authorizationUrl(state: string): URL {
    const url = new URL("https://api.notion.com/v1/oauth/authorize");
    url.search = new URLSearchParams({
      client_id: this.clientId,
      response_type: "code",
      owner: "user",
      redirect_uri: this.redirectUri.href,
      state,
    }).toString();
    return url;
  }

  exchange(code: string): Promise<Tokens> {
    const basic = Buffer.from(`${this.clientId}:${this.secret}`).toString("base64");
    return this.request("/oauth/token", `Basic ${basic}`, {
      grant_type: "authorization_code",
      code,
      redirect_uri: this.redirectUri.href,
    });
  }

  encrypt(tokens: Tokens, project: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(project));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(tokens)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
  }

  decrypt(encrypted: string, project: string): Tokens {
    const data = Buffer.from(encrypted, "base64");
    const decipher = createDecipheriv("aes-256-gcm", this.key, data.subarray(0, 12));
    decipher.setAAD(Buffer.from(project));
    decipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString());
  }

  async pages(token: string, cursor?: string) {
    const result = await this.request<{ results: Page[]; next_cursor: string | null }>(
      "/search", `Bearer ${token}`,
      { filter: { property: "object", value: "page" }, start_cursor: cursor, page_size: 25 },
    );
    const titles = new Map(result.results.map((page) => [page.id, pageTitle(page)]));
    return {
      pages: result.results.map((page) => {
        const title = titles.get(page.id) ?? "제목 없음";
        const parentTitle = page.parent?.page_id ? titles.get(page.parent.page_id) : undefined;
        return { id: page.id, title, ...(parentTitle ? { parentTitle } : {}) };
      }),
      cursor: result.next_cursor,
    };
  }

  async pageTitle(token: string, pageId: string) {
    return pageTitle(await this.request<Page>(`/pages/${pageId}`, `Bearer ${token}`));
  }

  async createTemplate(token: string, pageId: string, flow: string) {
    const auth = `Bearer ${token}`;
    const marker = `Wink 설정 ID ${flow}`;
    let templatePageId: string | undefined;
    for await (const block of this.children(auth, pageId)) {
      if (block.type !== "child_page" || block.child_page?.title !== templateTitle) continue;
      for await (const child of this.children(auth, block.id)) {
        if (child.paragraph?.rich_text.map((part) => part.plain_text).join("") === marker) {
          templatePageId = block.id;
          break;
        }
      }
      if (templatePageId) break;
    }
    if (!templatePageId) {
      const page = await this.request<{ id: string }>("/pages", auth, {
        parent: { type: "page_id", page_id: pageId },
        properties: { title: { type: "title", title: richText(templateTitle) } },
        children: [...guide.map(paragraph), paragraph(marker)],
      });
      templatePageId = page.id;
    }

    for await (const block of this.children(auth, templatePageId)) {
      if (block.type !== "child_database" || block.child_database?.title !== "테스크") continue;
      const database = await this.request<Template>(`/databases/${block.id}`, auth);
      return { templatePageId, ...templateDetails(database) };
    }

    const database = await this.request<Template>("/databases", auth, {
      parent: { type: "page_id", page_id: templatePageId },
      title: richText("테스크"),
      is_inline: true,
      initial_data_source: {
        properties: {
          "테스크": { title: {} },
          "선택": { select: { options: decisionOptions.map((name) => ({ name })) } },
          "필요 전공": { multi_select: { options: [] } },
        },
      },
    });
    return { templatePageId, ...templateDetails(database) };
  }

  private async *children(auth: string, pageId: string) {
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams({ page_size: "100" });
      if (cursor) query.set("start_cursor", cursor);
      const blocks: { results: Block[]; next_cursor: string | null } =
        await this.request(`/blocks/${pageId}/children?${query}`, auth);
      yield* blocks.results;
      cursor = blocks.next_cursor;
    } while (cursor);
  }

  private async request<T>(path: string, authorization: string, body?: object): Promise<T> {
    const response = await fetch(`https://api.notion.com/v1${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: authorization,
        "Notion-Version": "2026-03-11",
        "Content-Type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
    if (!response.ok) throw new Error(`Notion API 요청 실패 (${response.status})`);
    return await response.json() as T;
  }
}

type Template = {
  id: string;
  data_sources: { id: string }[];
};

type Block = {
  id: string;
  type: string;
  child_page?: { title: string };
  child_database?: { title: string };
  paragraph?: { rich_text: { plain_text: string }[] };
};

function templateDetails(database: Template) {
  const dataSource = database.data_sources[0];
  if (!dataSource) throw new Error("Notion 데이터 소스를 확인할 수 없습니다.");
  return { databaseId: database.id, dataSourceId: dataSource.id };
}
