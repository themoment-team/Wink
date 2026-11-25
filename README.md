# Wink Notion 연결

1. Notion 개발자 포털에서 Public connection을 생성하고 콘텐츠 읽기 및 삽입 권한을 부여합니다. 서버의 공개 HTTPS 주소로 `/notion/callback`을 등록합니다.
2. `.env.example`을 `.env`로 복사하고 `DISCORD_TOKEN`, `NOTION_CLIENT_ID`, `NOTION_CLIENT_SECRET`, `NOTION_REDIRECT_URI`, `NOTION_ENCRYPTION_KEY`를 설정합니다. Redirect URI는 Notion에 등록한 주소와 같아야 합니다. 암호화 키는 아래 명령으로 생성하고 서버에서 계속 같은 값을 사용합니다.

   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
   ```

3. Discord 개발자 포털에서 봇을 테스트 서버에 설치합니다. 공개 HTTPS 주소의 `/notion/start`와 콜백 경로 요청을 Wink 서버로 전달합니다.
4. 저장소 루트에서 `npm ci`, `npm run db:migrate`, `npm run build`, `npm start` 순서로 실행합니다. 하나의 Wink 프로세스가 해당 SQLite 파일을 사용하도록 배포합니다.

## 공용 패널 연결

- 공용 패널의 프로젝트 키는 `${guildId}:${channelId}`입니다. 저장된 Notion 연결 여부를 `NotionSetup.connection(projectId)`에서 조회할 수 있습니다.
- `src/notion-panel.ts`의 `notionPanelStatus(connected)`를 독립된 상태 줄로 패널 메시지나 임베드 설명에 넣습니다. `buildNotionPanelButtons(connected)`로 만든 버튼을 패널의 액션 행에 배치합니다. 봇의 `registerNotionInteractions`가 이 버튼을 처리합니다.
- 기본 갱신은 기존 패널의 Notion 상태와 버튼을 업데이트합니다. 패널 전체를 갱신하려면 `registerNotionInteractions(client, setup, refreshPanel)`에 `refreshPanel(message, connected, projectId)`을 전달합니다. 이 함수에서 GitHub 연결도 조회해 태스크·이슈 버튼을 함께 렌더링할 수 있습니다.

패널에서 **노션 연결**을 누르고 브라우저에서 인증한 다음 Discord로 돌아옵니다. 비공개 메뉴에서 페이지를 고르면 DG 태스크 양식이 생성되고 **노션에서 보기** 링크가 표시됩니다. 연결 변경·해제는 Discord에서 확인하고 확정한 뒤 적용됩니다. 해제된 프로젝트의 Notion 페이지와 테스크는 보존됩니다.
