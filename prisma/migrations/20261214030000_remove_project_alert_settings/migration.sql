-- Alert settings now belong to each user's alert_subscription.
-- Earlier migrations have already copied the project settings to existing subscriptions.
ALTER TABLE "project" DROP COLUMN "reminder_days";
ALTER TABLE "project" DROP COLUMN "notify_enabled";
