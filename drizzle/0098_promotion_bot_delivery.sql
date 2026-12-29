CREATE TABLE "web_association_promotion_delivery" (
	"promotion_id" uuid NOT NULL,
	"telegram_id" bigint NOT NULL,
	"state" varchar(8) NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"send_id" uuid,
	"asked_at" timestamp with time zone,
	"message_id" bigint,
	"link" text,
	"reason" varchar(24),
	"post_at" timestamp with time zone NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"not_after" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "web_association_promotion_delivery_pk" PRIMARY KEY("promotion_id","telegram_id"),
	CONSTRAINT "web_association_promotion_delivery_state" CHECK ("web_association_promotion_delivery"."state" IN ('pending', 'sending', 'sent', 'failed', 'unknown'))
);
--> statement-breakpoint
ALTER TABLE "web_association_promotion" ADD COLUMN "delivery" varchar(8) DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "web_association_promotion_delivery" ADD CONSTRAINT "web_association_promotion_delivery_promotion_id_web_association_promotion_id_fk" FOREIGN KEY ("promotion_id") REFERENCES "public"."web_association_promotion"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "web_association_promotion_delivery_state_idx" ON "web_association_promotion_delivery" USING btree ("state","next_attempt_at");--> statement-breakpoint
ALTER TABLE "web_association_promotion" ADD CONSTRAINT "web_association_promotion_delivery_mode" CHECK ("web_association_promotion"."delivery" IN ('manual', 'bot'));