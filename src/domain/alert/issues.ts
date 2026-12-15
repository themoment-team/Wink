export const DAY_MS = 24 * 60 * 60 * 1000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** 서버 시간대와 무관하게 한국 시간의 날짜를 일 단위 정수로 변환한다. */
export function calendarDay(date: Date): number {
  return Math.floor((date.getTime() + KST_OFFSET_MS) / DAY_MS);
}

export function isNotificationDue(lastNotifiedAt: Date | null, intervalDays: number, now: Date): boolean {
  return lastNotifiedAt === null || calendarDay(now) - calendarDay(lastNotifiedAt) >= intervalDays;
}

export interface AlertIssue {
  number: number;
  createdAt: string;
  assignees: string[];
}

export function overdueIssues(issues: AlertIssue[], login: string, now: Date, reminderDays = 7): AlertIssue[] {
  const cutoffDay = calendarDay(now) - reminderDays;
  return issues.filter((issue) =>
    calendarDay(new Date(issue.createdAt)) <= cutoffDay &&
    issue.assignees.some((assignee) => assignee.toLowerCase() === login.toLowerCase()),
  );
}
