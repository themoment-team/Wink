// GitHub App 연결 확인용 (커밋하지 않음: scripts/는 .gitignore 대상)
// 실행: npx tsx scripts/github-test.ts
import "dotenv/config";
import { createIssue, listRepos } from "../src/domain/github/github.client.js";

const INSTALLATION_ID = 185745544n;

function printError(error: unknown): void {
  const e = error as { status?: number; message?: string };
  console.error(`실패 status=${e.status ?? "-"} message=${e.message ?? String(error)}`);
}

async function main(): Promise<void> {
  if (!INSTALLATION_ID) throw new Error("INSTALLATION_ID를 입력해 주세요.");

  const repos = await listRepos(INSTALLATION_ID);
  console.log(`설치된 저장소 ${repos.length}개:`, repos);

  const first = repos[0];
  if (!first) throw new Error("설치된 저장소가 없습니다. GitHub App 설치 설정에서 저장소를 선택해 주세요.");

  const issue = await createIssue(INSTALLATION_ID, first, "[테스트] GitHub App 연결 확인", "Wink GitHub App 연결 테스트용 이슈입니다. 확인 후 닫아 주세요.");
  console.log(`이슈 생성 완료: #${issue.number} ${issue.url}`);
}

main().catch((error: unknown) => {
  printError(error);
  process.exitCode = 1;
});
