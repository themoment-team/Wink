-- CreateTable
CREATE TABLE "task_issue_link" (
    "project_id" INTEGER NOT NULL,
    "notion_page_id" TEXT NOT NULL,
    "github_repo" TEXT NOT NULL,
    "issue_number" BIGINT,
    "status" TEXT NOT NULL DEFAULT 'creating',
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,

    PRIMARY KEY ("project_id", "notion_page_id"),
    CONSTRAINT "task_issue_link_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "task_issue_link_status_idx" ON "task_issue_link"("status");
