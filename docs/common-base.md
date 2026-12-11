# 공통 기반 사용법 (src/global)

## 처음 세팅

```bash
npm install
cp .env.example .env          # 값 채우기 (ENCRYPTION_KEY 생성 명령은 .env.example 주석 참고)
npx prisma migrate dev        # DB 생성 + Prisma Client 생성 (src/generated/prisma, git에 안 올라감)
npm run dev
```

스키마를 바꿨으면 `npx prisma migrate dev --name <변경내용>` 으로 마이그레이션을 만들고 같이 커밋하세요.

## 규칙 요약

| 항목 | 규칙 |
| --- | --- |
| 디스코드/GitHub ID | 코드에서는 `string`, DB에서는 `BigInt`. 변환은 `toBigIntId` / `toStringId`. **`Number()` 금지** (끝자리 틀어짐) |
| project.id | `number` (SQLite 자동증가 때문에 Int) |
| customId | `"기능:동작:프로젝트ID"` 예) `task:add:1`. 프로젝트 없으면 `"기능:동작"` |
| 기능 등록 위치 | 자기 `src/domain/<기능>/index.ts` 에서 등록 → `src/index.ts`의 TODO 자리에 `import "./domain/<기능>/index.js";` 추가 |
| import 경로 | ESM이므로 상대 경로 끝에 `.js` 붙이기 (`"../../global/db/index.js"`) |

## prisma

```ts
import { prisma } from "../../global/db/index.js";
import { toBigIntId } from "../../global/util/discordId.js";

const projects = await prisma.project.findMany({
  where: { guildId: toBigIntId(interaction.guildId!) },
});
```

`new PrismaClient()`를 직접 만들지 말고 항상 이 `prisma`를 쓰세요.

## registerHandler (버튼 · 선택 메뉴 · 모달)

```ts
// src/domain/task/index.ts
import { ButtonBuilder, ButtonStyle } from "discord.js";
import { registerHandler, buildCustomId } from "../../global/interaction/index.js";

// 버튼 만들 때: customId는 buildCustomId로
new ButtonBuilder()
  .setCustomId(buildCustomId("task", "add", project.id)) // "task:add:1"
  .setLabel("태스크 추가")
  .setStyle(ButtonStyle.Primary);

// 처리: "task:*:*" 로 시작하는 버튼/선택 메뉴/모달 제출이 전부 여기로 온다
registerHandler("task", async (interaction, action, projectId, project) => {
  // project는 라우터가 이미 조회했고, 지금 서버의 project인 것까지 확인됨
  if (action === "add" && interaction.isButton()) {
    await interaction.showModal(/* customId: buildCustomId("task", "submit", projectId!) */);
  } else if (action === "submit" && interaction.isModalSubmit()) {
    // ...
  }
});
```

라우터가 대신 해 주는 것:
- 프로젝트가 없거나 다른 서버의 프로젝트면 핸들러를 부르지 않고 "프로젝트를 찾을 수 없어요" 안내
- 핸들러에서 에러가 나면 로그를 남기고 누른 사람에게만 "문제가 생겼어요. 다시 시도해 주세요." 응답
  → 핸들러 안에서 try/catch로 감쌀 필요 없음. 단, **에러 메시지에 토큰 같은 비밀값을 넣지 마세요** (로그에 남습니다)

슬래시 명령어(`/패널`)는 라우터가 처리하지 않습니다 (2번 담당).

## registerRoute (OAuth 콜백)

```ts
// src/domain/notion/index.ts
import { registerRoute, sendResultPage, consumeState } from "../../global/oauth/index.js";

registerRoute("/notion/callback", async (req, res) => {
  const result = await consumeState(req.query.state, "notion");
  if (!result) {
    return sendResultPage(res, { success: false, title: "연결 실패", message: "링크가 만료됐어요. 디스코드에서 다시 시도해 주세요." });
  }
  // result.guildId, result.discordUserId 로 저장 ...
  sendResultPage(res, { success: true, title: "노션 연결 완료", message: "디스코드로 돌아가세요." });
});
```

- 기본 GET, POST는 `registerRoute(path, handler, "post")`
- 서버 시작(`startServer`) 전에 등록해야 하므로 반드시 `src/index.ts`에서 import 되게 할 것
- 핸들러에서 throw 하면 공통 에러 페이지가 나갑니다. 로그에는 쿼리스트링(code/state)이 남지 않습니다
- `GET /health` → `ok`

## createState / consumeState

```ts
import { createState } from "../../global/oauth/index.js";

// 연결 버튼을 눌렀을 때
const state = await createState("notion", interaction.guildId!, interaction.user.id);
const url = `https://api.notion.com/v1/oauth/authorize?...&state=${state}`;
```

- type: `"notion" | "github_install" | "github_user"`
- 10분 뒤 만료, 한 번 `consumeState` 하면 삭제됨 (type이 다르거나 만료돼도 삭제 후 `null`)
- 만료된 state는 `src/index.ts`에서 10분마다 자동 정리
- `guild` 테이블에 해당 서버가 있어야 함 (FK). guild 저장은 2번 담당(guildCreate)

## encrypt / decrypt

```ts
import { randomUUID } from "node:crypto";
import { encrypt, decrypt } from "../../global/util/crypto.js";
import { projectNotionSnapshot, saveProjectNotionConnection } from "./notion.connection.js";

await saveProjectNotionConnection(
  { id: projectId, ...projectNotionSnapshot(previousConnection) },
  { workspaceId, workspaceName, connectedBy, scope: "panel", accessToken: encrypt(accessToken), revision: randomUUID() },
);
const token = decrypt(connection.accessToken);
```

- AES-256-GCM, 키는 `.env`의 `ENCRYPTION_KEY`. **키를 바꾸면 기존 값은 복호화 불가**
- 새 노션 연결은 패널별로 저장한다. 기존에 서버 인증으로 보드를 연결한 패널에서 다시 인증하면 공유 서버 인증을 갱신한다.
- 결과는 `v1:iv:tag:암호문` 형태의 문자열 하나
