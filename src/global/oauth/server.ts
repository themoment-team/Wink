import type { Server } from "node:http";
import express, { type ErrorRequestHandler, type RequestHandler, type Response } from "express";
import { config } from "../config/index.js";

/**
 * OAuth 콜백을 받는 Express 서버 틀.
 * 각 담당자는 자기 domain 폴더에서 registerRoute()로 경로만 등록한다.
 *   registerRoute("/notion/callback", handler)   ← 노션 담당
 *   registerRoute("/github/setup", handler)      ← GitHub 담당
 * startServer()가 호출된 뒤에는 등록할 수 없다 (index.ts에서 domain import가 먼저 되도록).
 */
const app = express();
app.disable("x-powered-by");

let started = false;

app.get("/health", (_req, res) => {
  res.type("text/plain").send("ok");
});

export type HttpMethod = "get" | "post";

export function registerRoute(path: string, handler: RequestHandler, method: HttpMethod = "get"): void {
  if (started) {
    throw new Error(`서버가 이미 시작되어 "${path}" 경로를 등록할 수 없습니다.`);
  }
  // Express 5는 async 핸들러에서 throw한 에러도 아래 에러 핸들러로 전달한다
  app[method](path, handler);
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export interface ResultPageOptions {
  success: boolean;
  /** 예: "노션 연결 완료" */
  title: string;
  /** 예: "디스코드로 돌아가세요." */
  message: string;
}

/** 콜백 결과를 보여주는 간단한 HTML 응답 */
export function sendResultPage(res: Response, { success, title, message }: ResultPageOptions): void {
  const color = success ? "#2e7d32" : "#c62828";
  const html = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: system-ui, sans-serif; background: #f5f5f7; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  main { background: #fff; padding: 32px 40px; border-radius: 12px; box-shadow: 0 2px 12px rgba(0,0,0,.08); text-align: center; max-width: 420px; }
  h1 { color: ${color}; font-size: 1.4rem; margin: 0 0 12px; }
  p { color: #333; margin: 0; }
</style>
</head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></main></body>
</html>`;
  res
    .status(success ? 200 : 400)
    .type("html")
    // 콜백 결과 페이지에는 본인 확인용 일회용 코드가 실릴 수 있고, URL에는 code·state가 들어온다.
    // 프록시·브라우저가 캐시하지 못하게 막는다.
    .set("Cache-Control", "no-store")
    .send(html);
}

/** 서버 시작. index.ts에서 모든 registerRoute 호출 이후에 실행 */
export function startServer(): Promise<Server> {
  started = true;

  app.use((_req, res) => {
    res.status(404).type("text/plain").send("not found");
  });

  const errorHandler: ErrorRequestHandler = (error, req, res, _next) => {
    // 쿼리스트링(code, state 등)은 비밀값이므로 경로만 로그에 남긴다
    const summary = error instanceof Error ? (error.stack ?? error.message) : String(error);
    console.error(`[oauth] ${req.method} ${req.path} 처리 중 오류\n${summary}`);
    if (res.headersSent) return;
    sendResultPage(res, {
      success: false,
      title: "문제가 생겼어요",
      message: "다시 시도해 주세요. 계속 실패하면 관리자에게 알려 주세요.",
    });
  };
  app.use(errorHandler);

  return new Promise((resolve, reject) => {
    const server = app.listen(config.PORT, (error?: Error) => {
      if (error) return reject(error);
      console.log(`[oauth] HTTP 서버 시작: http://localhost:${config.PORT}`);
      resolve(server);
    });
  });
}
