CREATE TABLE "common_group_label_courses" (
	"label_id" integer NOT NULL,
	"course_code" integer NOT NULL,
	"campus" text,
	"source" varchar(16) NOT NULL,
	"created_by_sub" text,
	"updated_at" timestamp (0) with time zone,
	"created_at" timestamp (0) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "common_group_label_courses_pk" PRIMARY KEY("label_id","course_code"),
	CONSTRAINT "common_group_label_courses_source_check" CHECK ("common_group_label_courses"."source" IN ('manual', 'matcher', 'llm'))
);
--> statement-breakpoint
CREATE TABLE "common_group_suggestions" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "common_group_suggestions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"kind" varchar(16) NOT NULL,
	"platform" varchar(2),
	"group_id" bigint,
	"label_id" integer,
	"value" varchar(128) NOT NULL,
	"course_code" integer,
	"campus" text,
	"confidence" varchar(16) NOT NULL,
	"source" varchar(16) NOT NULL,
	"reason" text NOT NULL,
	"status" varchar(16) DEFAULT 'pending' NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"tg_group_id" bigint GENERATED ALWAYS AS (CASE WHEN platform = 'tg' THEN group_id END) STORED,
	"wa_group_id" bigint GENERATED ALWAYS AS (CASE WHEN platform = 'wa' THEN group_id END) STORED,
	"updated_at" timestamp (0) with time zone,
	"created_at" timestamp (0) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "common_group_suggestions_once" UNIQUE NULLS NOT DISTINCT("platform","group_id","label_id","kind","value","source"),
	CONSTRAINT "common_group_suggestions_kind_check" CHECK ("common_group_suggestions"."kind" IN ('exam', 'label', 'label_course', 'hide', 'no_reco')),
	CONSTRAINT "common_group_suggestions_platform_check" CHECK ("common_group_suggestions"."platform" IN ('tg', 'wa')),
	CONSTRAINT "common_group_suggestions_confidence_check" CHECK ("common_group_suggestions"."confidence" IN ('exact', 'high', 'medium', 'low')),
	CONSTRAINT "common_group_suggestions_source_check" CHECK ("common_group_suggestions"."source" IN ('matcher', 'llm')),
	CONSTRAINT "common_group_suggestions_status_check" CHECK ("common_group_suggestions"."status" IN ('pending', 'accepted', 'rejected')),
	CONSTRAINT "common_group_suggestions_subject_check" CHECK (CASE WHEN "common_group_suggestions"."kind" = 'label_course'
        THEN "common_group_suggestions"."label_id" IS NOT NULL AND "common_group_suggestions"."platform" IS NULL AND "common_group_suggestions"."group_id" IS NULL
        ELSE "common_group_suggestions"."label_id" IS NULL AND "common_group_suggestions"."platform" IS NOT NULL AND "common_group_suggestions"."group_id" IS NOT NULL END),
	CONSTRAINT "common_group_suggestions_decided_check" CHECK (("common_group_suggestions"."status" = 'pending') = ("common_group_suggestions"."decided_at" IS NULL) AND ("common_group_suggestions"."decided_by" IS NULL OR "common_group_suggestions"."decided_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "tg_group_exam_links" (
	"group_id" bigint NOT NULL,
	"exam_code" text NOT NULL,
	"course_code" integer,
	"source" varchar(16) NOT NULL,
	"created_by_sub" text,
	"modified_by_sub" text,
	"updated_at" timestamp (0) with time zone,
	"created_at" timestamp (0) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tg_group_exam_links_pk" PRIMARY KEY("group_id","exam_code"),
	CONSTRAINT "tg_group_exam_links_exam_code_check" CHECK ("tg_group_exam_links"."exam_code" ~ '^[0-9]{6}$'),
	CONSTRAINT "tg_group_exam_links_source_check" CHECK ("tg_group_exam_links"."source" IN ('manual', 'matcher', 'llm'))
);
--> statement-breakpoint
CREATE TABLE "wa_group_exam_links" (
	"group_id" bigint NOT NULL,
	"exam_code" text NOT NULL,
	"course_code" integer,
	"source" varchar(16) NOT NULL,
	"created_by_sub" text,
	"modified_by_sub" text,
	"updated_at" timestamp (0) with time zone,
	"created_at" timestamp (0) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wa_group_exam_links_pk" PRIMARY KEY("group_id","exam_code"),
	CONSTRAINT "wa_group_exam_links_exam_code_check" CHECK ("wa_group_exam_links"."exam_code" ~ '^[0-9]{6}$'),
	CONSTRAINT "wa_group_exam_links_source_check" CHECK ("wa_group_exam_links"."source" IN ('manual', 'matcher', 'llm'))
);
--> statement-breakpoint
ALTER TABLE "common_group_label_courses" ADD CONSTRAINT "common_group_label_courses_label_id_common_group_labels_id_fk" FOREIGN KEY ("label_id") REFERENCES "public"."common_group_labels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "common_group_suggestions" ADD CONSTRAINT "common_group_suggestions_label_id_common_group_labels_id_fk" FOREIGN KEY ("label_id") REFERENCES "public"."common_group_labels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "common_group_suggestions" ADD CONSTRAINT "common_group_suggestions_tg_group_fk" FOREIGN KEY ("tg_group_id") REFERENCES "public"."tg_groups"("telegram_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "common_group_suggestions" ADD CONSTRAINT "common_group_suggestions_wa_group_fk" FOREIGN KEY ("wa_group_id") REFERENCES "public"."wa_groups"("group_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tg_group_exam_links" ADD CONSTRAINT "tg_group_exam_links_group_id_tg_groups_telegram_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."tg_groups"("telegram_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wa_group_exam_links" ADD CONSTRAINT "wa_group_exam_links_group_id_wa_groups_group_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."wa_groups"("group_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "common_group_label_courses_course_idx" ON "common_group_label_courses" USING btree ("course_code");--> statement-breakpoint
CREATE INDEX "common_group_suggestions_status_idx" ON "common_group_suggestions" USING btree ("status","id");--> statement-breakpoint
CREATE INDEX "tg_group_exam_links_exam_idx" ON "tg_group_exam_links" USING btree ("exam_code");--> statement-breakpoint
CREATE INDEX "wa_group_exam_links_exam_idx" ON "wa_group_exam_links" USING btree ("exam_code");