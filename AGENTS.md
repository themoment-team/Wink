# Wink

디스코드 버튼으로 노션 태스크와 GitHub 이슈를 관리하는 봇입니다.
TypeScript(ESM), discord.js, Express, Prisma(SQLite)를 사용합니다.

- 기능 명세: `README.md`
- 공통 모듈 사용법: `docs/common-base.md`
- 배포: `docs/deploy.md`

## 명령어

```bash
npm install
cp -n .env.example .env  # 값 채우기 (-n: 기존 .env는 덮어쓰지 않음)
npx prisma migrate dev   # DB 생성 + Prisma Client 생성
npm run dev
npm run build            # 타입 검사 겸 빌드
```

- 테스트와 린터는 아직 없습니다. 코드를 바꾼 뒤에는 `npm run build`로 확인합니다.
- `src/generated/prisma`는 생성되는 코드입니다. 직접 고치거나 커밋하지 않습니다.

## 구조

- `src/domain/<기능>`: 기능별 코드. `index.ts`에서 핸들러를 등록하고 `src/index.ts`에서 import합니다.
- `src/global`: 여러 기능이 함께 쓰는 코드 (config, db, interaction, oauth, util)

## 코드 규칙

- 상대 경로 import 끝에 `.js`를 붙입니다.
- 디스코드·GitHub ID를 `Number()`로 바꾸지 않습니다. 디스코드 ID는 `toBigIntId` / `toStringId`로 변환합니다. (예외: Octokit에 넘기는 설치 ID는 `github.client.ts`에서만 변환)
- `new PrismaClient()`를 만들지 않고 `src/global/db`의 `prisma`를 사용합니다.
- 환경변수는 `src/global/config`에서 읽고 검증합니다. 새로 추가하면 `.env.example`도 고칩니다.
- 버튼·선택 메뉴·모달의 `customId`는 `buildCustomId()`로 만듭니다(모달 안 입력칸은 제외). 형식은 `기능:동작:프로젝트ID`이며 100자를 넘을 수 없습니다.
- 인터랙션에는 3초 안에 응답해야 합니다. 외부 API를 부르기 전에 `deferReply()` / `deferUpdate()`를 호출합니다. 모달은 defer한 뒤 띄울 수 없으므로 느린 조회 없이 바로 띄웁니다.
- 사용자에게 보이는 문구는 한국어 해요체로 씁니다.

## 보안

- 노션 토큰은 `encrypt()`로 암호화해 저장합니다. GitHub 토큰은 저장하지 않습니다.
- 토큰, OAuth `code`·`state`, 외부 API 응답 본문을 로그나 에러 메시지에 넣지 않습니다.
- OAuth 콜백은 `consumeState()`로 확인합니다.
- 노션·GitHub 연결과 태스크 수정·삭제에는 서버 관리 권한(`ManageGuild`)을 확인합니다.
- 이슈·태스크 제목처럼 외부에서 온 글자는 이스케이프하고, 의도하지 않은 멘션이 가지 않게 `allowedMentions`를 지정합니다.

## DB 변경

- `prisma/schema.prisma`를 고친 뒤 `npx prisma migrate dev --name <변경내용>`으로 마이그레이션을 만들어 함께 커밋합니다.
- 이미 `main`에 있는 마이그레이션은 고치지 않습니다. 배포할 때 `prisma migrate deploy`로 자동 적용됩니다.

## 커밋 · 브랜치 · PR

- 커밋: `타입(도메인): 변경 사항` (`feat`, `fix`, `refactor`, `chore`, `test`, `docs`)
- 브랜치: `타입/kebab-english`. `main`에서 만들고 `main`으로 PR을 보냅니다. `develop`은 없습니다.
- PR 제목: `[도메인] 작업 내용`
- 하네스 스킬에 적힌 커밋 타입(`add`, `update` 등)이나 브랜치 규칙과 다르면 이 문서를 따릅니다.

## 하네스

`.claude/`, `.codex/`, `.agents/`의 스킬과 훅은 themoment-ai-harness-sync가 배포합니다. 직접 고치면 다음 동기화에서 덮어쓰이므로 하네스 레포에서 고칩니다. 받을 항목은 `.harness/sync.yml`에서 정합니다.
