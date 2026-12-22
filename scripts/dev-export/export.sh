#!/bin/sh
# Exports the public group catalogue (labels, visible Telegram and WhatsApp groups) for local development.
#
# Runs inside the PostgreSQL container and writes a gzipped tar of CSV files to stdout:
#
#   kubectl -n postgres exec -i deploy/postgres -- sh -s < scripts/dev-export/export.sh > dev-export.tar.gz
#
# Pass the database name after `sh -s --` when it is not `polinetwork_backend`.
#
# The export reads through a role that holds SELECT on the listed columns only, so a query that names any other
# column or table fails. The role and its grants live in one transaction that is rolled back: the database is
# left unchanged. Telegram ids and every invite link are replaced, and hidden groups are left out.
#
# The output still carries real group titles and label descriptions. Read the CSV files before sharing them,
# and keep them out of this repository, which is public.
set -eu

db="${1:-polinetwork_backend}"
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
cd "$dir"

psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$db" >&2 <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ;

CREATE ROLE dev_export_tmp NOLOGIN;
GRANT USAGE ON SCHEMA public TO dev_export_tmp;
GRANT SELECT (id, label, description, color) ON common_group_labels TO dev_export_tmp;
GRANT SELECT (telegram_id, title, tag, hide) ON tg_groups TO dev_export_tmp;
GRANT SELECT (group_id, label_id) ON tg_group_label_relations TO dev_export_tmp;
GRANT SELECT (group_id, title, hide) ON wa_groups TO dev_export_tmp;
GRANT SELECT (group_id, label_id) ON wa_group_label_relations TO dev_export_tmp;

SET LOCAL ROLE dev_export_tmp;
SET LOCAL transaction_read_only = on;

\copy (SELECT id, label, description, color, 'dev-export' FROM common_group_labels ORDER BY id) TO 'labels.csv' CSV
\copy (SELECT -3000000000000 - row_number() OVER (ORDER BY telegram_id), title, tag, 'https://t.me/+devfake' || row_number() OVER (ORDER BY telegram_id), false FROM tg_groups WHERE NOT hide ORDER BY telegram_id) TO 'tg_groups.csv' CSV
\copy (SELECT g.id, r.label_id FROM tg_group_label_relations r JOIN (SELECT telegram_id, -3000000000000 - row_number() OVER (ORDER BY telegram_id) AS id FROM tg_groups WHERE NOT hide) g ON g.telegram_id = r.group_id ORDER BY 1, 2) TO 'tg_rel.csv' CSV
\copy (SELECT group_id, title, 'https://chat.whatsapp.com/DEVFAKE' || group_id, false FROM wa_groups WHERE NOT hide ORDER BY group_id) TO 'wa_groups.csv' CSV
\copy (SELECT r.group_id, r.label_id FROM wa_group_label_relations r JOIN wa_groups g USING (group_id) WHERE NOT g.hide ORDER BY 1, 2) TO 'wa_rel.csv' CSV

ROLLBACK;
SQL

wc -l ./*.csv >&2
tar -czf - labels.csv tg_groups.csv tg_rel.csv wa_groups.csv wa_rel.csv
