-- Loads a dev export (see export.sh) into an empty, migrated local database.
--
--   bun db:migrate
--   tar -xzf dev-export.tar.gz -C /tmp/dev-export
--   (cd /tmp/dev-export && psql "$LOCAL_URL" -f "$OLDPWD/scripts/dev-export/import.sql")
--   bun run seed:db        # without --force, which would delete the imported groups
--
-- Run it once, before the seed: it fails on a database that already has labels or groups.
\set ON_ERROR_STOP on
BEGIN;
\copy common_group_labels (id, label, description, color, created_by_sub) FROM 'labels.csv' CSV
\copy tg_groups (telegram_id, title, tag, link, hide) FROM 'tg_groups.csv' CSV
\copy tg_group_label_relations (group_id, label_id) FROM 'tg_rel.csv' CSV
\copy wa_groups (group_id, title, link, hide) FROM 'wa_groups.csv' CSV
\copy wa_group_label_relations (group_id, label_id) FROM 'wa_rel.csv' CSV
SELECT setval(pg_get_serial_sequence('common_group_labels', 'id'), max(id)) FROM common_group_labels;
SELECT setval(pg_get_serial_sequence('wa_groups', 'group_id'), max(group_id)) FROM wa_groups;
COMMIT;
