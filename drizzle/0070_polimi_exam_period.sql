ALTER TABLE "polimi_group_exams" DROP CONSTRAINT "polimi_group_exams_semester_check";--> statement-breakpoint
ALTER TABLE "polimi_track_exams" DROP CONSTRAINT "polimi_track_exams_semester_check";--> statement-breakpoint
ALTER TABLE "polimi_group_exams" ADD COLUMN "period" text;--> statement-breakpoint
ALTER TABLE "polimi_track_exams" ADD COLUMN "period" text;--> statement-breakpoint
-- Rows loaded under 0069 keep when they're taught: semester 1 or 2 becomes S1 or S2.
UPDATE "polimi_group_exams" SET "period" = 'S' || "semester" WHERE "semester" IS NOT NULL;--> statement-breakpoint
UPDATE "polimi_track_exams" SET "period" = 'S' || "semester" WHERE "semester" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "polimi_group_exams" DROP COLUMN "semester";--> statement-breakpoint
ALTER TABLE "polimi_track_exams" DROP COLUMN "semester";--> statement-breakpoint
ALTER TABLE "polimi_group_exams" ADD CONSTRAINT "polimi_group_exams_period_check" CHECK ("polimi_group_exams"."period" IN ('S1', 'S2', 'T1', 'T2', 'T3'));--> statement-breakpoint
ALTER TABLE "polimi_track_exams" ADD CONSTRAINT "polimi_track_exams_period_check" CHECK ("polimi_track_exams"."period" IN ('S1', 'S2', 'T1', 'T2', 'T3'));