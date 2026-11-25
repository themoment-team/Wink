-- CreateTable
CREATE TABLE "guild" (
    "guild_id" BIGINT NOT NULL PRIMARY KEY,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "notion_connection" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "guild_id" BIGINT NOT NULL,
    "access_token" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "workspace_name" TEXT NOT NULL,
    "connected_by" BIGINT NOT NULL,
    "connected_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "notion_connection_guild_id_fkey" FOREIGN KEY ("guild_id") REFERENCES "guild" ("guild_id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "project" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "guild_id" BIGINT NOT NULL,
    "panel_channel_id" BIGINT NOT NULL,
    "panel_message_id" BIGINT NOT NULL,
    "notion_page_id" TEXT,
    "notion_database_id" TEXT,
    "github_installation_id" BIGINT,
    "github_repo" TEXT,
    "reminder_days" INTEGER NOT NULL DEFAULT 7,
    "notify_enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "project_guild_id_fkey" FOREIGN KEY ("guild_id") REFERENCES "guild" ("guild_id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "alert_subscription" (
    "project_id" INTEGER NOT NULL,
    "discord_user_id" BIGINT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY ("project_id", "discord_user_id"),
    CONSTRAINT "alert_subscription_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "issue_notification" (
    "project_id" INTEGER NOT NULL,
    "issue_number" BIGINT NOT NULL,
    "notified_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY ("project_id", "issue_number"),
    CONSTRAINT "issue_notification_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "oauth_state" (
    "state" TEXT NOT NULL PRIMARY KEY,
    "type" TEXT NOT NULL,
    "guild_id" BIGINT NOT NULL,
    "discord_user_id" BIGINT NOT NULL,
    "expires_at" DATETIME NOT NULL,
    CONSTRAINT "oauth_state_guild_id_fkey" FOREIGN KEY ("guild_id") REFERENCES "guild" ("guild_id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "github_user_link" (
    "discord_user_id" BIGINT NOT NULL PRIMARY KEY,
    "github_user_id" BIGINT NOT NULL,
    "github_login" TEXT NOT NULL,
    "linked_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE UNIQUE INDEX "notion_connection_guild_id_key" ON "notion_connection"("guild_id");

-- CreateIndex
CREATE UNIQUE INDEX "project_panel_channel_id_key" ON "project"("panel_channel_id");

-- CreateIndex
CREATE INDEX "project_guild_id_idx" ON "project"("guild_id");

-- CreateIndex
CREATE INDEX "oauth_state_expires_at_idx" ON "oauth_state"("expires_at");
