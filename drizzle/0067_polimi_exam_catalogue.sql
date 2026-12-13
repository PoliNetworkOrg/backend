CREATE TABLE "polimi_exam_groups" (
	"academic_year" integer NOT NULL,
	"group_id" integer NOT NULL,
	"group_code" text NOT NULL,
	"cross_programme" boolean NOT NULL,
	"external_provider" boolean NOT NULL,
	CONSTRAINT "polimi_exam_groups_pk" PRIMARY KEY("academic_year","group_id"),
	CONSTRAINT "polimi_exam_groups_external_check" CHECK (NOT "polimi_exam_groups"."external_provider" OR "polimi_exam_groups"."cross_programme")
);
--> statement-breakpoint
CREATE TABLE "polimi_exams" (
	"academic_year" integer NOT NULL,
	"exam_code" text NOT NULL,
	"name_it" text NOT NULL,
	"name_en" text NOT NULL,
	CONSTRAINT "polimi_exams_pk" PRIMARY KEY("academic_year","exam_code"),
	CONSTRAINT "polimi_exams_exam_code_check" CHECK ("polimi_exams"."exam_code" ~ '^[0-9]{6}$')
);
--> statement-breakpoint
CREATE TABLE "polimi_group_exams" (
	"academic_year" integer NOT NULL,
	"group_id" integer NOT NULL,
	"exam_code" text NOT NULL,
	"sections" smallint,
	"languages" text[] DEFAULT '{}'::text[] NOT NULL,
	"campus" text,
	"type" text,
	"semester" smallint,
	"cfu" real NOT NULL,
	"position" smallint NOT NULL,
	CONSTRAINT "polimi_group_exams_pk" PRIMARY KEY("academic_year","group_id","position"),
	CONSTRAINT "polimi_group_exams_semester_check" CHECK ("polimi_group_exams"."semester" IN (1, 2)),
	CONSTRAINT "polimi_group_exams_cfu_check" CHECK ("polimi_group_exams"."cfu" >= 0)
);
--> statement-breakpoint
CREATE TABLE "polimi_track_exams" (
	"academic_year" integer NOT NULL,
	"course_code" integer NOT NULL,
	"track_code" text NOT NULL,
	"study_year" smallint NOT NULL,
	"exam_code" text NOT NULL,
	"sections" smallint,
	"languages" text[] DEFAULT '{}'::text[] NOT NULL,
	"campus" text,
	"type" text,
	"semester" smallint,
	"cfu" real NOT NULL,
	"position" smallint NOT NULL,
	"optional" boolean NOT NULL,
	CONSTRAINT "polimi_track_exams_pk" PRIMARY KEY("academic_year","course_code","track_code","study_year","position"),
	CONSTRAINT "polimi_track_exams_study_year_check" CHECK ("polimi_track_exams"."study_year" BETWEEN 1 AND 6),
	CONSTRAINT "polimi_track_exams_semester_check" CHECK ("polimi_track_exams"."semester" IN (1, 2)),
	CONSTRAINT "polimi_track_exams_cfu_check" CHECK ("polimi_track_exams"."cfu" >= 0)
);
--> statement-breakpoint
CREATE TABLE "polimi_track_groups" (
	"academic_year" integer NOT NULL,
	"course_code" integer NOT NULL,
	"track_code" text NOT NULL,
	"group_id" integer NOT NULL,
	"study_years" integer[] DEFAULT '{}'::integer[] NOT NULL,
	CONSTRAINT "polimi_track_groups_pk" PRIMARY KEY("academic_year","course_code","track_code","group_id")
);
--> statement-breakpoint
CREATE TABLE "polimi_tracks" (
	"academic_year" integer NOT NULL,
	"course_code" integer NOT NULL,
	"track_code" text NOT NULL,
	"name" text NOT NULL,
	"same_as" text,
	CONSTRAINT "polimi_tracks_pk" PRIMARY KEY("academic_year","course_code","track_code"),
	CONSTRAINT "polimi_tracks_same_as_check" CHECK ("polimi_tracks"."same_as" <> "polimi_tracks"."track_code")
);
--> statement-breakpoint
ALTER TABLE "polimi_group_exams" ADD CONSTRAINT "polimi_group_exams_group_fk" FOREIGN KEY ("academic_year","group_id") REFERENCES "public"."polimi_exam_groups"("academic_year","group_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "polimi_group_exams" ADD CONSTRAINT "polimi_group_exams_exam_fk" FOREIGN KEY ("academic_year","exam_code") REFERENCES "public"."polimi_exams"("academic_year","exam_code") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "polimi_track_exams" ADD CONSTRAINT "polimi_track_exams_track_fk" FOREIGN KEY ("academic_year","course_code","track_code") REFERENCES "public"."polimi_tracks"("academic_year","course_code","track_code") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "polimi_track_exams" ADD CONSTRAINT "polimi_track_exams_exam_fk" FOREIGN KEY ("academic_year","exam_code") REFERENCES "public"."polimi_exams"("academic_year","exam_code") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "polimi_track_groups" ADD CONSTRAINT "polimi_track_groups_track_fk" FOREIGN KEY ("academic_year","course_code","track_code") REFERENCES "public"."polimi_tracks"("academic_year","course_code","track_code") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "polimi_track_groups" ADD CONSTRAINT "polimi_track_groups_group_fk" FOREIGN KEY ("academic_year","group_id") REFERENCES "public"."polimi_exam_groups"("academic_year","group_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "polimi_tracks" ADD CONSTRAINT "polimi_tracks_same_as_fk" FOREIGN KEY ("academic_year","course_code","same_as") REFERENCES "public"."polimi_tracks"("academic_year","course_code","track_code") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "polimi_group_exams_exam_idx" ON "polimi_group_exams" USING btree ("academic_year","exam_code");--> statement-breakpoint
CREATE INDEX "polimi_track_exams_exam_idx" ON "polimi_track_exams" USING btree ("academic_year","exam_code");--> statement-breakpoint
CREATE INDEX "polimi_track_groups_group_idx" ON "polimi_track_groups" USING btree ("academic_year","group_id");