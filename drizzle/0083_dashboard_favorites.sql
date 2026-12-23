CREATE TABLE "common_dashboard_favorites" (
	"sub" text NOT NULL,
	"section" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "common_dashboard_favorites_sub_section_pk" PRIMARY KEY("sub","section")
);
