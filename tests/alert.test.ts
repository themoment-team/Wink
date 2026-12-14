import assert from "node:assert/strict";
import { test } from "node:test";
import { DAY_MS, overdueIssues } from "../src/domain/alert/issues.js";

test("7일 경계를 포함하고 담당자를 대소문자 구분 없이 확인한다", () => {
  const now = new Date("2026-12-14T00:00:00Z");
  const issue = (number: number, age: number, assignees: string[]) => ({
    number, createdAt: new Date(now.getTime() - age).toISOString(), assignees,
  });
  assert.deepEqual(overdueIssues([
    issue(1, 7 * DAY_MS, ["OctoCat"]),
    issue(2, 7 * DAY_MS - 1, ["octocat"]),
    issue(3, 8 * DAY_MS, ["other"]),
    issue(4, 9 * DAY_MS, []),
    issue(5, 8 * DAY_MS, ["other", "octocat"]),
  ], "octocat", now).map((item) => item.number), [1, 5]);
});

test("설정한 경과 일수를 적용한다", () => {
  const now = new Date("2026-12-14T00:00:00Z");
  const issues = [3, 5, 10].map((days) => ({
    number: days, createdAt: new Date(now.getTime() - days * DAY_MS).toISOString(), assignees: ["octocat"],
  }));
  assert.deepEqual(overdueIssues(issues, "octocat", now, 5).map((issue) => issue.number), [5, 10]);
  assert.deepEqual(overdueIssues(issues, "octocat", now, 11), []);
});
