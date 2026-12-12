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

`src/tg/reencrypt.ts` converts the existing rows. It runs about 10 minutes after the backend starts (so the old pod of a
rolling update is gone) and in the daily cron (04:23 server time), in every environment. It is idempotent.

- It reads `tg_users` in batches of 500 by `user_id`: rows with a value not in v2, and every row with a username or a
  username index, whose index it recomputes (this repairs indexes left stale by old pods). Then `tg_messages` by
  primary key: rows whose message is not in v2, `''` included.
- Each value is decrypted, sealed in v2 and decrypted again; a mismatch aborts the run. The row is written only if it
  still holds what was read (compare-and-set); otherwise it is counted as skipped. `updated_at` is kept as it was.
- The plaintext stays the same, except for usernames: they are stored normalized, as `encryptUser` has stored them
  since April 2026. Rows written before kept the capitals Telegram sent, and the lookup by username never found them;
  the job lowercases them, and stores NULL for a value that isn't a valid username.
- Each batch runs in a transaction holding `pg_try_advisory_xact_lock(198074, 3)`. If another instance holds it, the
  run stops.
- A row whose legacy value can't be decrypted can never be read, so it is deleted, but only if the rows that fail in
  that table are at most `max(10, 1 %)` of the rows scanned. Above that (a wrong `ENCRYPTION_KEY`?) nothing is deleted,
  an error is logged and the run stops. A v2 value that doesn't decrypt is logged and never deleted: it may come from a
  newer key. Logs carry ids, never values: a database error is logged by its codes (`errno`, `routine`) with the table
  and the row id, never with its message or the query's parameters, which hold the old and new ciphertexts.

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
3. Part 3 (backend#219) removes the legacy format and this job. Start it when the summary line reports `remaining=0`
   for both `tg_users` and `tg_messages`, and soon: until then a forged legacy value would be converted into a valid v2
   one.

## Maintainer follow-up

[backend#220](https://github.com/PoliNetworkOrg/backend/issues/220), for maintainers with production access:

- After the job reports 0 remaining, run `VACUUM FULL tg_users;` and `VACUUM FULL tg_messages;` at a quiet time: the old
  row versions stay in the table files until then.
- Dumps, snapshots, WAL archives and replicas made before the job still hold the weakly encrypted data. Give each an
  expiry or delete it.
- Record the incident and decide with the DPO about notification; once part 3 is merged, note that backups from before
  the job need a part 2 image to restore.
