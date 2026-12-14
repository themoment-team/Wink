import assert from "node:assert/strict";
import { test } from "node:test";
import { DAY_MS, isNotificationDue } from "../src/domain/alert/issues.js";

test("최초 알림은 즉시 가능하고 설정한 일수의 경계부터 재알림 가능하다", () => {
  const now = new Date("2026-12-14T00:00:00Z");
  assert.equal(isNotificationDue(null, 3, now), true);
  assert.equal(isNotificationDue(new Date(now.getTime() - 3 * DAY_MS + 1), 3, now), false);
  assert.equal(isNotificationDue(new Date(now.getTime() - 3 * DAY_MS), 3, now), true);
});

test("같은 마지막 알림 시각에도 개인별 간격과 변경된 설정을 적용한다", () => {
  const now = new Date("2026-12-14T00:00:00Z");
  const last = new Date(now.getTime() - 2 * DAY_MS);
  assert.equal(isNotificationDue(last, 1, now), true);
  assert.equal(isNotificationDue(last, 3, now), false);
  assert.equal(isNotificationDue(last, 2, now), true);
});
