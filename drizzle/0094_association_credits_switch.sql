-- Credits become the switch `association-credits`. The one in force so far was `enabled` in the latest rules: if on, the
-- switch starts on; if off, no row, as off is its default. A row already there was decided in Admin, and stays.
INSERT INTO "common_switches" ("name", "on", "reason", "changed_by", "changed_at")
SELECT 'association-credits', true, 'Already on in the credit rules', NULL, now()
FROM (SELECT "rules" FROM "web_association_credit_rules" ORDER BY "id" DESC LIMIT 1) AS "latest"
WHERE ("latest"."rules" ->> 'enabled')::boolean
ON CONFLICT ("name") DO NOTHING;
