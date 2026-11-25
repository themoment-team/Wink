# Wink Notion 연결

1. Notion 개발자 포털에서 Public connection을 생성하고 콘텐츠 읽기 및 삽입 권한을 부여합니다. 서버의 공개 HTTPS 주소로 `/notion/callback`을 등록합니다.
2. `.env.example`을 `.env`로 복사하고 `DISCORD_TOKEN`, `NOTION_CLIENT_ID`, `NOTION_CLIENT_SECRET`, `NOTION_REDIRECT_URI`, `NOTION_ENCRYPTION_KEY`를 설정합니다. Redirect URI는 Notion에 등록한 주소와 같아야 합니다. 암호화 키는 아래 명령으로 생성하고 서버에서 계속 같은 값을 사용합니다.

   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
   ```

3. Discord 개발자 포털에서 **Message Content Intent**를 활성화합니다. 공개 HTTPS 주소의 `/notion/start`, 콜백 경로, `/notion/pages` 요청을 Wink 서버로 전달합니다.
4. 저장소 루트에서 `npm ci`, `npm run db:migrate`, `npm run build`, `npm start` 순서로 실행합니다. 하나의 Wink 프로세스가 해당 SQLite 파일을 사용하도록 배포합니다.

Discord 채널에서 `!노션`으로 연결 메뉴를 엽니다. 서버 관리 권한이 있는 사용자가 Notion 인증과 페이지 선택을 마치면 선택한 페이지 아래에 DG 태스크 양식이 생성됩니다. 연결 변경은 새 페이지를 확인하고 확정한 뒤 적용됩니다. 연결을 해제하면 Wink에 저장된 채널 연결이 삭제되며, Notion 페이지와 태스크는 보존됩니다.
