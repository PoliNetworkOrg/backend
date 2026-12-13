# Telegram data encryption

`tg_users.first_name`, `last_name`, `username` and `tg_messages.message` are encrypted by the backend
(`src/utils/cipher.ts`). Until backend#136 they used AES-256-GCM with a fixed all-zero IV, which reuses one keystream for
every value. This page describes the format that replaces it and how existing rows move to it.

## The v2 format

```text
v2.<kid>.<base64url(nonce[12] ‖ tag[16] ‖ ciphertext)>
```

- AES-256-GCM, a random 96-bit nonce for every value, a 128-bit tag. Base64url without padding; parsing is strict
  (three parts, canonical base64url, at least 28 bytes), and every failure is a `DecryptError`.
- `kid` names the key generation. It is `k1`; there is no rotation so far.
- Keys come from `ENCRYPTION_KEY` with HKDF-SHA256 (empty salt), one per purpose and generation. The labels are
  claimed once at startup, so two purposes can't share a key:
  - `polinetwork-backend/tg.users/aes-256-gcm/k1`
  - `polinetwork-backend/tg.messages/aes-256-gcm/k1`
  - `polinetwork-backend/tg.users.username/hmac-sha256/k1` (blind index)
- Each value is bound to its row and column as additional authenticated data: the JSON array
  `["v2", kid, purpose, ...context]` with ids as decimal strings. The contexts are built by one helper each, from the
  ids of the stored row:
  - users, `userFieldContext`: `["tg_users", userId, "first_name" | "last_name" | "username"]`
  - messages, `messageContext`: `["tg_messages", chatId, messageId, authorId]`

  A value copied into another row or column doesn't decrypt.
- `tg_users.username_index` is the blind index of the username: `hex(HMAC-SHA256(k_idx, normalized))`, where
  `normalizeTelegramUsername` trims, strips one `@`, checks `^[A-Za-z0-9_]{1,32}$` and lowercases. `getByUsername` finds
  candidates by index and returns only one whose decrypted username matches, so a stale index never returns someone
  else.

The legacy format, `<iv hex>:<ciphertext hex>:<tag hex>` under PBKDF2 keys, is still read, with any IV: rows written
before April 2026 carry random IVs, later ones the zero IV. The legacy format stored `""` as itself. Since part 2
nothing writes it.

## The re-encryption job

`src/tg/reencrypt.ts` converts the existing rows. It runs about 10 minutes after the backend starts and in the daily
cron (04:23 server time), in every environment. It is idempotent.

- It reads `tg_users` in batches of 500 by `user_id`: rows with a value not in v2, and every row with a username or a
  username index, whose index it recomputes (this repairs indexes left stale by old pods). Then `tg_messages` by
  primary key: rows whose message is not in v2, `''` included.
- For each conversion, the job decrypts the value, seals it in v2 and decrypts it again. A mismatch aborts the run.
  The row is written only if it still matches what was read (compare-and-set), otherwise it is counted as skipped.
  `updated_at` is kept as it was.
- The plaintext stays the same, except for usernames: they are stored normalized, as `encryptUser` has stored them
  since April 2026. Rows written before kept the capitals Telegram sent, and the lookup by username never found them;
  the job lowercases them, and stores NULL for a value that isn't a valid username. A legacy empty last name, which
  `decryptUser` already reads as missing, is stored as NULL too.
- Each batch runs in a transaction with a one-second lock timeout and takes the advisory lock
  (`pg_try_advisory_xact_lock(198074, 3)`) for that transaction only. A run that finds it held when a batch starts
  stops with `locked`. Two overlapping runs (a rollout, a boot during the cron) can therefore take turns for a few
  batches before one of them stops, and the one that stops may be the one that started first; the compare-and-set
  writes and the rechecked deletes keep that safe.
- A row with an unreadable legacy value is eligible for deletion only if the failed rows in that table are at most
  `max(10, 1 % of rows scanned)`. Above that threshold, the job logs an error and stops approving deletions. The final
  scan batch saves approvals in `tg_reencrypt_delete_approvals` as keyed fingerprints of the approved row revisions.
  The next run can finish approved deletions after a failure. Each delete rechecks the fingerprint, decryption failure
  and row revision before removing the row and its approval in the same transaction. If a row changed before a retry,
  any new deletion approval for that row waits for a later run.
- If an unreadable v2 value is encountered in a scanned row, the job logs the row id, preserves the value and converts
  any readable legacy fields alongside it. An unreadable username keeps its existing index. The job skips v2 messages
  and users whose names are all v2 or null and whose username and index are both null. A zero `failed` count covers
  only scanned rows.
- Database errors are logged by their codes (`errno`, `routine`), table and row id. Query text, parameters and
  ciphertexts stay out of the logs.

Every run logs one summary line:

```text
[TG-REENCRYPT] completed: tg_users converted=… skipped=… deleted=… failed=… remaining=…; tg_messages converted=… …
```

- `completed`, `locked` (another instance was running) or `aborted` (error level: see the log lines before it).
- `converted`: rows rewritten. `skipped`: rows the bot changed in the meantime, picked up by the next run.
  `deleted`: rows that couldn't be decrypted, deleted. `failed`: rows that couldn't be decrypted, deleted or not.
- `remaining`: rows still holding a value not in v2, counted at the end of the run. The goal is `remaining=0` for both
  tables.

## Rollout

1. Part 1 (backend#217) reads v2 and fills the blind index. Writes stay legacy.
2. Part 2 (backend#218) writes v2 and adds the job. Merge it only once part 1's image runs in production: every push
   to `main` cancels the image build in progress, and an old pod that can't read v2 would fail on the new rows.
3. Part 3 (backend#219) removes the legacy format and this job. Wait for a `completed` summary reporting `remaining=0`
   for both tables from a run whose logged `startedAt` follows the shutdown of the last part 1 pod. A run during the
   rollout can count before that pod writes its last legacy row. Start part 3 soon after this gate passes to close the
   remaining window for forged legacy values. Drop `tg_reencrypt_delete_approvals` after the last part 2 pod stops.

### Rolling back

- Safe rollback targets: any image from part 1 (backend#221, `b0a13a4`) on, such as the image production ran before
  part 2 (`80fdabe`). They read v2, and they ignore `tg_reencrypt_delete_approvals`, which can stay.
- Never roll back to an image from before part 1: it can't read v2, so every user and message written or converted
  since part 2 fails to decrypt (the bot gets `DECRYPT_ERROR`, the admin's user list leaves those users out).
- A part 1 image writes legacy rows again. After a rollback, the part 3 gate starts over: wait for a new
  `remaining=0` from a run that started after the rolled-back pods stopped, even if an earlier run had reported it.
- During a rollout or a rollback, a part 1 pod's bulk user upsert can occasionally deadlock with the job. PostgreSQL
  aborts one side: the bot puts the users back in its queue and retries, or the job's run ends `aborted` and the
  next run carries on.

### When the summary isn't `completed` with `remaining=0`

- `completed` with `remaining>0` while an old pod is still running, or soon after: rows written after the scan.
  The next run (the 04:23 cron, or a pod restart, which runs the job ten minutes after boot) converts them.
- `locked`: another instance was running the job, normally during a rollout. Check that instance's summary.
- `aborted` after a lock timeout (`55P03`) or a deadlock (`40P01`): another writer held a row, for example the cron's
  message purge when a pod booted shortly before 04:23. Everything converted so far stays committed; the next run
  carries on. If it repeats every day, restart the pod at a quiet time.
- `aborted` with a `failed` count above the threshold (`max(10, 1 %)` of the rows scanned): too many rows can't be
  decrypted, which is more likely a wrong `ENCRYPTION_KEY` than damaged data. The job deletes nothing and stops
  before `tg_messages`, and it repeats on every run until someone acts: check the key, then look at the logged row ids.
  Legacy messages also expire with the 7-day retention, but `tg_users` will not reach `remaining=0` by itself, and
  part 3 must wait.
- `aborted` on a decrypt mismatch or any other error: look at the lines logged before it (codes, table, row id); don't
  merge part 3 until a later run reports `completed` with `remaining=0`.

## Maintainer follow-up

[backend#220](https://github.com/PoliNetworkOrg/backend/issues/220), for maintainers with production access:

- After the job reports 0 remaining, run `VACUUM FULL tg_users;` and `VACUUM FULL tg_messages;` at a quiet time: the old
  row versions stay in the table files until then.
- Dumps, snapshots, WAL archives and replicas made before the job still hold the weakly encrypted data. Give each an
  expiry or delete it.
- Record the incident and decide with the DPO about notification; once part 3 is merged, note that backups from before
  the job need a part 2 image to restore.
