CREATE TABLE "web_association_credit_entry" (
	"id" uuid PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "web_association_credit_entry_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"association_id" uuid NOT NULL,
	"period" varchar(10) NOT NULL,
	"kind" varchar(16) NOT NULL,
	"bucket" varchar(16) NOT NULL,
	"amount" integer NOT NULL,
	"promotion_id" uuid,
	"reverses_id" uuid,
	"reason" text,
	"actor_sub" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "web_association_credit_entry_kind" CHECK ("web_association_credit_entry"."kind" IN ('grant', 'bonus', 'expiry', 'debit', 'reversal', 'adjustment', 'sanction')),
	CONSTRAINT "web_association_credit_entry_bucket" CHECK ("web_association_credit_entry"."bucket" IN ('general', 'bonus')),
	CONSTRAINT "web_association_credit_entry_amount" CHECK (CASE WHEN "web_association_credit_entry"."kind" IN ('grant', 'bonus', 'reversal') THEN "web_association_credit_entry"."amount" > 0 WHEN "web_association_credit_entry"."kind" = 'adjustment' THEN "web_association_credit_entry"."amount" <> 0 ELSE "web_association_credit_entry"."amount" < 0 END),
	CONSTRAINT "web_association_credit_entry_promotion" CHECK (("web_association_credit_entry"."kind" IN ('debit', 'reversal')) = ("web_association_credit_entry"."promotion_id" IS NOT NULL)),
	CONSTRAINT "web_association_credit_entry_reverses" CHECK (("web_association_credit_entry"."kind" = 'reversal') = ("web_association_credit_entry"."reverses_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "web_association_credit_period" (
	"period" varchar(10) PRIMARY KEY NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"opened_by" text NOT NULL,
	"opened_by_name" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "web_association_credit_rules" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "web_association_credit_rules_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"rules" jsonb NOT NULL,
	"actor_sub" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "web_association_credit_sanction" (
	"id" uuid PRIMARY KEY NOT NULL,
	"association_id" uuid NOT NULL,
	"from_period" varchar(10) NOT NULL,
	"periods" integer NOT NULL,
	"reason" text NOT NULL,
	"actor_sub" text NOT NULL,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "web_association_credit_entry" ADD CONSTRAINT "web_association_credit_entry_association_id_web_association_registry_id_fk" FOREIGN KEY ("association_id") REFERENCES "public"."web_association_registry"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_association_credit_entry" ADD CONSTRAINT "web_association_credit_entry_promotion_id_web_association_promotion_id_fk" FOREIGN KEY ("promotion_id") REFERENCES "public"."web_association_promotion"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_association_credit_entry" ADD CONSTRAINT "web_association_credit_entry_reverses_id_web_association_credit_entry_id_fk" FOREIGN KEY ("reverses_id") REFERENCES "public"."web_association_credit_entry"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_association_credit_sanction" ADD CONSTRAINT "web_association_credit_sanction_association_id_web_association_registry_id_fk" FOREIGN KEY ("association_id") REFERENCES "public"."web_association_registry"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "web_association_credit_entry_association_idx" ON "web_association_credit_entry" USING btree ("association_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "web_association_credit_entry_semester_idx" ON "web_association_credit_entry" USING btree ("association_id","period","kind","bucket") WHERE "web_association_credit_entry"."kind" IN ('grant', 'bonus', 'expiry');--> statement-breakpoint
CREATE UNIQUE INDEX "web_association_credit_entry_debit_idx" ON "web_association_credit_entry" USING btree ("promotion_id","bucket") WHERE "web_association_credit_entry"."kind" = 'debit';--> statement-breakpoint
CREATE UNIQUE INDEX "web_association_credit_entry_reversal_idx" ON "web_association_credit_entry" USING btree ("reverses_id") WHERE "web_association_credit_entry"."kind" = 'reversal';--> statement-breakpoint
CREATE INDEX "web_association_credit_sanction_association_idx" ON "web_association_credit_sanction" USING btree ("association_id","at");
--> statement-breakpoint
-- The RRI's rules, off: the Direttivo turns credits on from the dashboard.
INSERT INTO "web_association_credit_rules" ("rules", "actor_sub") VALUES (
  '{"enabled": false, "semesterGrant": 300, "semesterStarts": [{"month": 9, "day": 1}, {"month": 2, "day": 1}], "costs": {"levelGeneral": 200, "courseAll": 300, "examGroup": 50, "courseBroadcast": 100, "poliassociazioni": 0}, "ownCourseMultiplierPercent": 50, "bonus": {"amount": 100, "courseCodes": []}, "sanctionSemesters": 2}',
  'system'
);
--> statement-breakpoint
-- Rules, movements and sanctions are written once: a balance is the sum of its movements, and a correction is a new one.
-- The only change let through is the actor after an account merge: to the account the old one is recorded as merged into.
CREATE FUNCTION "web_association_credit_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF to_jsonb(NEW) - 'actor_sub' = to_jsonb(OLD) - 'actor_sub' AND EXISTS (
      SELECT FROM "common_merged_subjects" WHERE "sub" = OLD."actor_sub" AND "into_sub" = NEW."actor_sub"
    ) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "web_association_credit_rules_append_only"
  BEFORE UPDATE OR DELETE ON "web_association_credit_rules"
  FOR EACH ROW EXECUTE FUNCTION "web_association_credit_append_only"();
--> statement-breakpoint
CREATE TRIGGER "web_association_credit_entry_append_only"
  BEFORE UPDATE OR DELETE ON "web_association_credit_entry"
  FOR EACH ROW EXECUTE FUNCTION "web_association_credit_append_only"();
--> statement-breakpoint
CREATE TRIGGER "web_association_credit_sanction_append_only"
  BEFORE UPDATE OR DELETE ON "web_association_credit_sanction"
  FOR EACH ROW EXECUTE FUNCTION "web_association_credit_append_only"();
--> statement-breakpoint
-- TRUNCATE skips row triggers, and a TRUNCATE ... CASCADE from the promotions or the registry would reach them too.
CREATE TRIGGER "web_association_credit_rules_no_truncate"
  BEFORE TRUNCATE ON "web_association_credit_rules"
  FOR EACH STATEMENT EXECUTE FUNCTION "web_association_credit_append_only"();
--> statement-breakpoint
CREATE TRIGGER "web_association_credit_entry_no_truncate"
  BEFORE TRUNCATE ON "web_association_credit_entry"
  FOR EACH STATEMENT EXECUTE FUNCTION "web_association_credit_append_only"();
--> statement-breakpoint
CREATE TRIGGER "web_association_credit_sanction_no_truncate"
  BEFORE TRUNCATE ON "web_association_credit_sanction"
  FOR EACH STATEMENT EXECUTE FUNCTION "web_association_credit_append_only"();
