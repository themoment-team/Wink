CREATE TABLE "project" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "guild_id" TEXT NOT NULL,
    "channel_id" TEXT NOT NULL,
    "notion_page_id" TEXT,
    "notion_page_title" TEXT,
    "notion_template_id" TEXT,
    "notion_database_id" TEXT,
    "notion_data_source_id" TEXT
);

CREATE TABLE "notion_connection" (
    "project_id" TEXT NOT NULL PRIMARY KEY,
    "revision" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "encrypted_tokens" TEXT NOT NULL,
    CONSTRAINT "notion_connection_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "oauth_state" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "project_id" TEXT NOT NULL,
    "base_revision" TEXT,
    "ticket" TEXT,
    "state" TEXT,
    "browser" TEXT,
    "encrypted_tokens" TEXT,
    "page_id" TEXT,
    "page_title" TEXT,
    "expires_at" DATETIME NOT NULL,
    CONSTRAINT "oauth_state_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "project_guild_id_channel_id_key" ON "project"("guild_id", "channel_id");
CREATE UNIQUE INDEX "oauth_state_project_id_key" ON "oauth_state"("project_id");
CREATE UNIQUE INDEX "oauth_state_ticket_key" ON "oauth_state"("ticket");
CREATE UNIQUE INDEX "oauth_state_state_key" ON "oauth_state"("state");
CREATE UNIQUE INDEX "oauth_state_browser_key" ON "oauth_state"("browser");
CREATE INDEX "oauth_state_expires_at_idx" ON "oauth_state"("expires_at");
