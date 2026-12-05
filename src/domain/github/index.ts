import { registerHandler } from "../../global/interaction/index.js";
import { registerRoute } from "../../global/oauth/index.js";
import { GITHUB_FEATURE, handleCallback, handleGithubInteraction, handleSetup } from "./github.connect.js";

// [GitHub 연결] 버튼, 저장소 선택 메뉴
registerHandler(GITHUB_FEATURE, (interaction, action, _projectId, project) =>
  handleGithubInteraction(interaction, action, project),
);

// GitHub App 설정의 Setup URL (앱 설치 완료)
registerRoute("/github/setup", handleSetup);
// GitHub App 설정의 Callback URL (설치한 사람 확인용 GitHub 로그인)
registerRoute("/github/callback", handleCallback);
