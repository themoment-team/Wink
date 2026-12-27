import { ActionRowBuilder, ButtonBuilder, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle, type Client } from "discord.js";
import { prisma } from "../../global/db/index.js";
import { buildCustomId, registerHandler } from "../../global/interaction/index.js";
import { toBigIntId, toStringId } from "../../global/util/discordId.js";
import { isGithubConfigured, listOpenIssuesForAlerts } from "../github/github.client.js";
import { githubAccountButton, githubAccountManageButtons } from "../github/github.connect.js";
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
      await prisma.alertSubscription.upsert({
        where: subscriptionKey,
        create: { projectId: project.id, discordUserId, reminderDays, notificationIntervalDays, notifyEnabled: enabled === "켜기" },
        update: { reminderDays, notificationIntervalDays, notifyEnabled: enabled === "켜기" },
      });
      const link = await prisma.githubUserLink.findUnique({ where: { discordUserId } });
      await interaction.editReply({
        content: `이 프로젝트에서 내 알림을 ${enabled === "켜기" ? "켰어요" : "껐어요"}. 이슈 생성 후 ${reminderDays}일 이상 열린 담당 이슈가 대상이며, 마지막 알림 후 ${notificationIntervalDays}일 간격으로 다시 알려요. 다음 검사부터 내 알림에만 적용돼요.${link ? "" : " 알림을 받으려면 GitHub 계정을 연결해 주세요."}`,
        components: link ? [] : [new ActionRowBuilder<ButtonBuilder>().addComponents(githubAccountButton(project.id))],
      });
    }
    return;
  }
  if (action === "subscribe" && interaction.isButton()) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await prisma.alertSubscription.upsert({
      where: subscriptionKey,
      create: { projectId: project.id, discordUserId },
      update: {},
    });
    const link = await prisma.githubUserLink.findUnique({ where: { discordUserId } });
    await interaction.editReply({
      content: link
        ? `연결된 GitHub 계정 ${link.githubLogin}으로 이 프로젝트의 알림을 등록했어요. 기존 알림 설정은 유지돼요. [알림 설정]에서 사용 여부와 간격을 변경할 수 있어요. 연결 계정은 모든 프로젝트에서 같이 쓰이며, 아래 버튼으로 변경하거나 해제할 수 있어요.`
        : "이 프로젝트의 알림 등록을 저장했어요. 아래 버튼으로 GitHub 계정을 연결하면 다음 정기 검사부터 연결 계정을 사용해요.",
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
        ...(link ? githubAccountManageButtons(project.id) : [githubAccountButton(project.id)]),
      )],
      allowedMentions: { parse: [] },
    });
  } else if (action === "save" && interaction.isModalSubmit()) {
    await interaction.reply({ content: "GitHub 아이디 직접 입력이 계정 연결 방식으로 변경됐어요. 패널의 [알림 등록]을 다시 눌러 주세요.", flags: MessageFlags.Ephemeral });
  }
});

/** startupTasks가 끝난 직후 첫 검사를 하고, 이후 24시간마다 검사한다. */
export function startAlertScheduler(client: Client, startupTasks: Promise<unknown> = Promise.resolve()): () => Promise<void> {
  let running: Promise<void> | undefined;
  let stopped = false;
  async function scan(): Promise<void> {
    const projects = await prisma.project.findMany({
      where: { githubRepo: { not: null }, githubInstallationId: { not: null }, alertSubscriptions: { some: { notifyEnabled: true } } },
      include: { alertSubscriptions: { where: { notifyEnabled: true } } },
    });
    for (const project of projects) {
      if (stopped) return;
      try {
        const now = new Date();
        const dueSubscriptions = project.alertSubscriptions.filter((s) =>
          isNotificationDue(s.lastNotifiedAt, s.notificationIntervalDays, now));
        if (!dueSubscriptions.length) continue;
        const links = await prisma.githubUserLink.findMany({
          where: { discordUserId: { in: dueSubscriptions.map((s) => s.discordUserId) } },
        });
        const linksByUser = new Map(links.map((link) => [link.discordUserId, link]));
        const subscriptions = dueSubscriptions.flatMap((s) => {
          const link = linksByUser.get(s.discordUserId);
          return link ? [{ ...s, githubLogin: link.githubLogin, githubUserId: link.githubUserId }] : [];
        });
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
          if (!currentSubscription?.notifyEnabled ||
            !isNotificationDue(currentSubscription.lastNotifiedAt, currentSubscription.notificationIntervalDays, now)) continue;
          const currentLink = await prisma.githubUserLink.findUnique({ where: { discordUserId: subscription.discordUserId } });
          // 조회 중 계정이나 경과 일수가 변경되면 다음 검사에서 새 조건으로 조회한다.
          if (!currentLink || currentLink.githubUserId !== subscription.githubUserId || currentLink.githubLogin !== subscription.githubLogin || currentSubscription.reminderDays !== subscription.reminderDays) continue;
          const overdue = overdueIssues(issues, currentLink.githubLogin, now, currentSubscription.reminderDays);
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
  function runScan(): void {
    if (running || stopped || !isGithubConfigured()) return;
    running = scan().catch((error: unknown) => {
      console.error("[alert] 주기 작업 실패", error instanceof Error ? error.message : "unknown");
    }).finally(() => { running = undefined; });
  }
  // 타이머는 메모리에만 있어 재시작하면 24시간을 처음부터 다시 세므로, 시작 작업(패널 점검 등)이 끝난 직후에도 한 번 검사한다.
  // 알린 적 있는 사용자는 마지막 알림 시각과 재알림 간격으로 걸러진다.
  // 아직 알린 적 없는 구독은 재시작할 때마다 이슈를 다시 조회하며, 알림 전송 뒤 시각 저장이 실패하면 중복 알림이 갈 수 있다.
  void startupTasks.then(runScan);
  const timer = setInterval(runScan, ALERT_SCAN_INTERVAL_MS);
  timer.unref();
  return async () => { stopped = true; clearInterval(timer); await running; };
}
