CREATE TABLE "common_group_signals_daily" (
	"platform" varchar(2) NOT NULL,
	"group_id" bigint NOT NULL,
	"day" date NOT NULL,
	"clicks" integer NOT NULL,
	CONSTRAINT "common_group_signals_daily_platform_group_id_day_pk" PRIMARY KEY("platform","group_id","day"),
	CONSTRAINT "common_group_signals_daily_platform_check" CHECK ("common_group_signals_daily"."platform" IN ('tg', 'wa')),
	CONSTRAINT "common_group_signals_daily_clicks_check" CHECK ("common_group_signals_daily"."clicks" >= 0)
);
--> statement-breakpoint
CREATE INDEX "common_group_signals_daily_day_idx" ON "common_group_signals_daily" USING btree ("day");