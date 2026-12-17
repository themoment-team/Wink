-- Keep subscriptions and personal settings; use the OAuth-verified github_user_link instead.
-- Manually entered logins cannot be migrated into verified account links.
ALTER TABLE "alert_subscription" DROP COLUMN "github_login";
