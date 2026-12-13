CREATE TABLE "tg_reencrypt_delete_approvals" (
	"table_name" text NOT NULL,
	"row_id" text NOT NULL,
	"fingerprint" text NOT NULL,
	CONSTRAINT "tg_reencrypt_delete_approvals_table_name_fingerprint_pk" PRIMARY KEY("table_name","fingerprint")
);
