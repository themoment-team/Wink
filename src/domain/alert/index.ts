import { ActionRowBuilder, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle, type Client } from "discord.js";
import { prisma } from "../../global/db/index.js";
import { buildCustomId, registerHandler } from "../../global/interaction/index.js";
import { toBigIntId, toStringId } from "../../global/util/discordId.js";
import { isGithubConfigured, listOpenIssuesForAlerts } from "../github/github.client.js";
import { isNotificationDue, overdueIssues } from "./issues.js";

const ALERT_SCAN_INTERVAL_MS = 24 * 60 * 60 * 1000;

registerHandler("alert", async (interaction, action, _projectId, project) => {
  if (!project) return;
  const discordUserId = toBigIntId(interaction.user.id);
  const subscriptionKey = { projectId_discordUserId: { projectId: project.id, discordUserId } };
  if (action === "settings" || action === "saveSettings") {
    if (action === "settings" && interaction.isButton()) {
      const settings = await prisma.alertSubscription.findUnique({ where: subscriptionKey });
      await interaction.showModal(new ModalBuilder()
        .setCustomId(buildCustomId("alert", "saveSettings", project.id))
        .setTitle("내 알림 설정")
        .addComponents(
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder().setCustomId("reminderDays").setLabel("이슈 생성 후 경과 일수 (1~3650일)")
              .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(4).setValue(String(settings?.reminderDays ?? 7)),
          ),
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder().setCustomId("notificationIntervalDays").setLabel("마지막 알림 후 알림 간격 (1~3650일)")
              .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(4).setValue(String(settings?.notificationIntervalDays ?? 1)),
          ),
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder().setCustomId("notifyEnabled").setLabel("알림 사용 여부 (켜기 / 끄기)")
              .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(2).setValue((settings?.notifyEnabled ?? true) ? "켜기" : "끄기"),
          ),
        ));
    } else if (action === "saveSettings" && interaction.isModalSubmit()) {
      const rawDays = interaction.fields.getTextInputValue("reminderDays").trim();
      const reminderDays = Number(rawDays);
      const rawIntervalDays = interaction.fields.getTextInputValue("notificationIntervalDays").trim();
      const notificationIntervalDays = Number(rawIntervalDays);
      const enabled = interaction.fields.getTextInputValue("notifyEnabled").trim();
      if (!/^\d{1,4}$/.test(rawDays) || reminderDays < 1 || reminderDays > 3650 ||
        !/^\d{1,4}$/.test(rawIntervalDays) || notificationIntervalDays < 1 || notificationIntervalDays > 3650 || !["켜기", "끄기"].includes(enabled)) {
        await interaction.reply({ content: "경과 일수와 알림 간격은 1~3650 사이의 정수, 알림 사용 여부는 '켜기' 또는 '끄기'로 입력해 주세요.", flags: MessageFlags.Ephemeral });
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const settings = await prisma.alertSubscription.upsert({
        where: subscriptionKey,
        create: { projectId: project.id, discordUserId, reminderDays, notificationIntervalDays, notifyEnabled: enabled === "켜기" },
        update: { reminderDays, notificationIntervalDays, notifyEnabled: enabled === "켜기" },
      });
      await interaction.editReply(`이 프로젝트에서 내 알림을 ${enabled === "켜기" ? "켰어요" : "껐어요"}. 이슈 생성 후 ${reminderDays}일 이상 열린 담당 이슈가 대상이며, 마지막 알림 후 ${notificationIntervalDays}일 간격으로 다시 알려요. 다음 검사부터 내 알림에만 적용돼요.${settings.githubLogin ? "" : " [알림 등록]에서 GitHub 아이디도 등록해 주세요."}`);
    }
    return;
  }
  if (action === "subscribe" && interaction.isButton()) {
    await interaction.showModal(new ModalBuilder()
      .setCustomId(buildCustomId("alert", "save", project.id))
      .setTitle("이슈 알림 등록")
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder().setCustomId("githubLogin").setLabel("GitHub 아이디 (예: octocat)")
          .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(39),
      )));
  } else if (action === "save" && interaction.isModalSubmit()) {
    const githubLogin = interaction.fields.getTextInputValue("githubLogin").trim().toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/.test(githubLogin)) {
      await interaction.reply({ content: "올바른 GitHub 아이디를 입력해 주세요. 프로필 주소나 @는 제외해 주세요.", flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await prisma.alertSubscription.upsert({
      where: { projectId_discordUserId: { projectId: project.id, discordUserId } },
      create: { projectId: project.id, discordUserId, githubLogin },
      update: { githubLogin },
    });
    await interaction.editReply({ content: `GitHub 아이디 ${githubLogin}을 등록했어요. 다시 등록하면 아이디가 변경돼요. 경과 일수와 알림 사용 여부는 [알림 설정]에서 관리해요.`, allowedMentions: { parse: [] } });
  }
});

export function startAlertScheduler(client: Client): () => Promise<void> {
  let running: Promise<void> | undefined;
  let stopped = false;
  async function scan(): Promise<void> {
    const projects = await prisma.project.findMany({
      where: { githubRepo: { not: null }, githubInstallationId: { not: null }, alertSubscriptions: { some: { githubLogin: { not: null }, notifyEnabled: true } } },
      include: { alertSubscriptions: { where: { notifyEnabled: true, githubLogin: { not: null } } } },
    });
    for (const project of projects) {
      if (stopped) return;
      try {
        const now = new Date();
        const subscriptions = project.alertSubscriptions.filter((s) => s.githubLogin &&
          isNotificationDue(s.lastNotifiedAt, s.notificationIntervalDays, now));
        if (!subscriptions.length) continue;
        const issues = await listOpenIssuesForAlerts(project.githubInstallationId!, project.githubRepo!,
          subscriptions.map((s) => ({ githubLogin: s.githubLogin!, reminderDays: s.reminderDays })), now);
        if (!issues.length) continue;
        const channel = await client.channels.fetch(toStringId(project.panelChannelId));
        if (!channel?.isTextBased() || !channel.isSendable()) continue;
        // 외부 API 조회 중 프로젝트가 삭제되거나 저장소 연결이 바뀌었는지 한 번 확인한다.
        const currentProject = await prisma.project.findUnique({ where: { id: project.id } });
        if (!currentProject || currentProject.githubRepo !== project.githubRepo || currentProject.githubInstallationId !== project.githubInstallationId) continue;
        for (const subscription of subscriptions) {
          if (stopped) return;
          const currentSubscription = await prisma.alertSubscription.findUnique({
            where: { projectId_discordUserId: { projectId: project.id, discordUserId: subscription.discordUserId } },
          });
          if (!currentSubscription?.notifyEnabled || !currentSubscription.githubLogin ||
            !isNotificationDue(currentSubscription.lastNotifiedAt, currentSubscription.notificationIntervalDays, now)) continue;
          // 조회 중 계정이나 경과 일수가 변경되면 다음 검사에서 새 조건으로 조회한다.
          if (currentSubscription.githubLogin !== subscription.githubLogin || currentSubscription.reminderDays !== subscription.reminderDays) continue;
          const overdue = overdueIssues(issues, currentSubscription.githubLogin, now, currentSubscription.reminderDays);
          if (!overdue.length) continue;
          try {
            const userId = toStringId(subscription.discordUserId);
            const links = overdue.slice(0, 10).map((issue) => `- <https://github.com/${project.githubRepo}/issues/${issue.number}>`);
            await channel.send({
              content: `<@${userId}> 담당 이슈 중 생성 후 ${currentSubscription.reminderDays}일 이상 해결되지 않은 이슈가 ${overdue.length}개 있어요.\n${links.join("\n")}${overdue.length > 10 ? "\n(앞의 10개만 표시)" : ""}`,
              allowedMentions: { parse: [], users: [userId] },
            });
            await prisma.alertSubscription.update({
              where: { projectId_discordUserId: { projectId: project.id, discordUserId: subscription.discordUserId } },
              data: { lastNotifiedAt: now },
            });
          } catch (error) {
            console.error(`[alert] 알림 전송 실패 (project=${project.id})`, error instanceof Error ? error.message : "unknown");
          }
        }
      } catch (error) {
        console.error(`[alert] 감지 실패 (project=${project.id})`, error instanceof Error ? error.message : "unknown");
      }
    }
  }
  const timer = setInterval(() => {
    if (running || stopped || !isGithubConfigured()) return;
    running = scan().catch((error: unknown) => {
      console.error("[alert] 주기 작업 실패", error instanceof Error ? error.message : "unknown");
    }).finally(() => { running = undefined; });
  }, ALERT_SCAN_INTERVAL_MS);
  timer.unref();
  return async () => { stopped = true; clearInterval(timer); await running; };
}
