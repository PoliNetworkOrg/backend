CREATE TABLE "web_association_promotion_whatsapp_group" (
	"promotion_id" uuid NOT NULL,
	"whatsapp_id" bigint NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "web_association_promotion_whatsapp_group_pk" PRIMARY KEY("promotion_id","whatsapp_id")
);
--> statement-breakpoint
ALTER TABLE "web_association_promotion_whatsapp_group" ADD CONSTRAINT "web_association_promotion_whatsapp_group_promotion_id_web_association_promotion_id_fk" FOREIGN KEY ("promotion_id") REFERENCES "public"."web_association_promotion"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "web_association_promotion_whatsapp_group_idx" ON "web_association_promotion_whatsapp_group" USING btree ("whatsapp_id","at");