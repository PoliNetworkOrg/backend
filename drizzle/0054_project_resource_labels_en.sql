ALTER TABLE "web_project_resources" RENAME COLUMN "label" TO "label_it";--> statement-breakpoint
ALTER TABLE "web_project_resources" ADD COLUMN "label_en" text;