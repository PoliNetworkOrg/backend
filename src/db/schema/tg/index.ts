import * as auditLog from "./audit-log"
import * as grants from "./grants"
import * as groups from "./groups"
import * as messageDays from "./message-days"
import * as messages from "./messages"
import * as moderationItems from "./moderation-items"
import * as reencrypt from "./reencrypt-delete-approvals"
import * as removedUserDays from "./removed-user-days"
import * as test from "./test"
import * as users from "./users"

export const schema = {
  ...groups,
  ...test,
  ...messages,
  ...messageDays,
  ...moderationItems,
  ...reencrypt,
  ...auditLog,
  ...users,
  ...removedUserDays,
  ...grants,
}
