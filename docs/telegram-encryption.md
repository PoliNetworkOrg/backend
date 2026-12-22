# Telegram data encryption

`tg_users.first_name`, `last_name`, `username`, `tg_messages.message` and `tg_moderation_items.content` are encrypted by
the backend (`src/utils/cipher.ts`). Until backend#136 the first four used AES-256-GCM with a fixed all-zero IV, which reuses one keystream for
every value. This page describes the format that replaced it, how existing rows were moved to it, and what that means
for restoring old backups.

## The v2 format

```text
v2.<kid>.<base64url(nonce[12] ‖ tag[16] ‖ ciphertext)>
```

- AES-256-GCM, a random 96-bit nonce for every value, a 128-bit tag. Base64url without padding; parsing is strict
  (three parts, the `v2` prefix, canonical base64url, at least 28 bytes), and every failure is a `DecryptError`. It is
  the only format read: a legacy payload, or a bare `""`, is a `DecryptError` like any other malformed value. A NULL
  `last_name` or `username` means there is none; v2 seals `""` like any other value.
- `kid` names the key generation. It is `k1`; there is no rotation so far.
- Keys come from `ENCRYPTION_KEY` with HKDF-SHA256 (empty salt), one per purpose and generation. The labels are
  claimed once at startup, so two purposes can't share a key:
  - `polinetwork-backend/tg.users/aes-256-gcm/k1`
  - `polinetwork-backend/tg.messages/aes-256-gcm/k1`
  - `polinetwork-backend/tg.moderation/aes-256-gcm/k1`
  - `polinetwork-backend/tg.users.username/hmac-sha256/k1` (blind index)

  The same helpers (`subkey`, `sealBody`, `openBody`) also seal the invitation links waiting in the association mail
  outbox (`src/associations/mail-secret.ts`), under the subkey `association-outbox`, with the mail's id as additional
  data and the same `nonce ‖ tag ‖ ciphertext` body, without the `v2.<kid>.` prefix.
- Each value is bound to its row and column as additional authenticated data: the JSON array
  `["v2", kid, purpose, ...context]` with ids as decimal strings. The contexts are built by one helper each, from the
  ids of the stored row:
  - users, `userFieldContext`: `["tg_users", userId, "first_name" | "last_name" | "username"]`
  - messages, `messageContext`: `["tg_messages", chatId, messageId, authorId]`
  - moderation cards, `itemContentContext`: `["tg_moderation_items", id, "content"]`

  A value copied into another row or column doesn't decrypt.
- `tg_users.username_index` is the blind index of the username: `hex(HMAC-SHA256(k_idx, normalized))`, where
  `normalizeTelegramUsername` trims, strips one `@`, checks `^[A-Za-z0-9_]{1,32}$` and lowercases. `getByUsername` finds
  candidates by index and returns only one whose decrypted username matches, so a stale index never returns someone
  else.

## The legacy format and its removal

The legacy format was `<iv hex>:<ciphertext hex>:<tag hex>`, AES-256-GCM under a PBKDF2 key salted with the purpose
(`tg.users`, `tg.messages`), with no binding to the row. Rows written before April 2026 carried random IVs, later ones
the zero IV, and `""` was stored as itself. It went away in three releases:

1. Part 1 (backend#217) read v2 and filled the blind index. Writes stayed legacy.
2. Part 2 (backend#218) wrote v2 and added a job, `src/tg/reencrypt.ts`, run after boot and in the daily cron. It
   converted every legacy value to v2 (decrypting, sealing, decrypting again, then writing with compare-and-set),
   repaired stale username indexes, stored usernames lowercased (NULL if invalid), turned a legacy `""` last name or
   username into NULL, and deleted rows whose legacy values couldn't be decrypted, within a safety limit (approved in
   `tg_reencrypt_delete_approvals`, then rechecked before each delete). Each run logged a summary line ending in
   `remaining=…` per table. In production it reported `remaining=0` for both tables, with nothing failed or deleted,
   on December 13, 2026.
3. Part 3 (backend#219) removed legacy decryption, the legacy username lookup and the job, once the job had logged
   `remaining=0` for both `tg_users` and `tg_messages` in production. Until then a forged legacy value planted in the
   database would have been converted into a valid v2 one. The job's advisory lock, number 3 of class 198074, is free.
   The `tg_reencrypt_delete_approvals` table is still there, empty: part 3 adds no migration, because a part 2 pod can
   still run the job while part 3 rolls out. A later migration drops it.

Roll back only to an image from part 2 (backend#218) on. A part 1 image can read v2, but it writes legacy rows again,
which this backend can't read once it is back.

## Restoring a backup

The backend now reads v2 only. A database backup taken before part 2's job reported `remaining=0` still holds legacy
rows, which this backend can't read and which nothing converts any more:

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:7fbf580b51b55fe70adc85af3555ba0c4d538038142fa27d726203e96e7fd97f -->

1. Restore the backup. Before starting an image built from part 2 (backend#218), confirm its `ENCRYPTION_KEY` matches
   the key used when the backup was taken. The image can still read legacy rows and runs the job about 10 minutes after
   it starts.
2. Wait for the job's summary line to report `remaining=0` for both tables (`[TG-REENCRYPT] completed: … remaining=0;
   tg_messages … remaining=0`). If failures exceed `max(10, 1 %)` of the rows scanned in a table with undecryptable
   legacy rows, the job stops without approving new deletions for that table. This limit does not verify the key: a wrong
   key can cause deletions when failures are within the limit.
3. Upgrade to the current image after both tables report `remaining=0`.

<!-- /coderabbit-ai-generated:v1 -->

Restoring such a backup straight onto the current image leaves every legacy row unreadable: users and messages come back
as decryption errors, and users can't be found by username until the bot rewrites them.

## Maintainer follow-up

[backend#220](https://github.com/PoliNetworkOrg/backend/issues/220), for maintainers with production access:

- After the job reported 0 remaining, run `VACUUM FULL tg_users;` and `VACUUM FULL tg_messages;` at a quiet time: the
  old row versions stay in the table files until then.
- Dumps, snapshots, WAL archives and replicas made before the job still hold the weakly encrypted data. Give each an
  expiry or delete it; until it goes, restoring it follows [Restoring a backup](#restoring-a-backup).
- Record the incident and decide with the DPO about notification.
