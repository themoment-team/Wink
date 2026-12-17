ALTER TABLE "alert_subscription" ADD COLUMN "reminder_days" INTEGER NOT NULL DEFAULT 7;
ALTER TABLE "alert_subscription" ADD COLUMN "notify_enabled" BOOLEAN NOT NULL DEFAULT true;

-- Preserve existing behavior for already registered users.
UPDATE "alert_subscription"
SET "reminder_days" = (SELECT "reminder_days" FROM "project" WHERE "project"."id" = "alert_subscription"."project_id"),
    "notify_enabled" = (SELECT "notify_enabled" FROM "project" WHERE "project"."id" = "alert_subscription"."project_id");
