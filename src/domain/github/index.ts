import { registerHandler } from "../../global/interaction/index.js";
import { registerRoute } from "../../global/oauth/index.js";
import { GITHUB_FEATURE, handleGithubInteraction, handleSetup } from "./github.connect.js";

// [GitHub 연결] 버튼, 저장소 선택 메뉴
registerHandler(GITHUB_FEATURE, (interaction, action, _projectId, project) =>
  handleGithubInteraction(interaction, action, project),
);

// GitHub App 설정의 Setup URL
registerRoute("/github/setup", handleSetup);
