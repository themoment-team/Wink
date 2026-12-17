BEGIN;

ALTER TABLE "notion_connection" ADD COLUMN "revision" TEXT NOT NULL DEFAULT '';
ALTER TABLE "panel_notion_connection" ADD COLUMN "revision" TEXT NOT NULL DEFAULT '';

COMMIT;
