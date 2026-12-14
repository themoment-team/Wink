export const DAY_MS = 24 * 60 * 60 * 1000;

export function isNotificationDue(lastNotifiedAt: Date | null, intervalDays: number, now: Date): boolean {
  return lastNotifiedAt === null || now.getTime() - lastNotifiedAt.getTime() >= intervalDays * DAY_MS;
}

export interface AlertIssue {
  number: number;
  createdAt: string;
  assignees: string[];
}

export function overdueIssues(issues: AlertIssue[], login: string, now: Date, reminderDays = 7): AlertIssue[] {
  return issues.filter((issue) =>
    Date.parse(issue.createdAt) <= now.getTime() - reminderDays * DAY_MS &&
    issue.assignees.some((assignee) => assignee.toLowerCase() === login.toLowerCase()),
  );
}
