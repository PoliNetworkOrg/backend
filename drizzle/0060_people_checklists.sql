CREATE TABLE "people_checklists" (
	"id" text PRIMARY KEY NOT NULL,
	"not_socio" boolean DEFAULT false NOT NULL,
	"passkey_dismissed" boolean DEFAULT false NOT NULL,
	"done_since" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL
);
