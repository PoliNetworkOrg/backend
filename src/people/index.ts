import { DB } from "@/db"
import { sendPeopleEmail } from "@/emails/mailer"
import { env } from "@/env"
import { idp } from "@/idp"
import { soci } from "@/soci"
import { fail } from "./model"
import { createPeopleService } from "./service"
import { createPeoplePgStore } from "./store-pg"
import { telegramUsernames } from "./telegram-pg"

export const people = createPeopleService({
  store: createPeoplePgStore(DB),
  dashboardUrl: env.ESIGN_DASHBOARD_URL.replace(/\/$/, ""),
  async directory() {
    if (!idp?.directory)
      fail(
        "PRECONDITION_FAILED",
        "auth_not_configured",
        "PoliNetwork Auth's account directory isn't configured here: accounts can't be searched or linked."
      )
    return idp.directory()
  },
  peopleRoles: idp?.peopleRoles ?? null,
  telegramUsernames: telegramUsernames(DB),
  socios: (entraObjectIds) => soci.byAccounts(entraObjectIds),
  sendMail: sendPeopleEmail,
  mailPerMinute: env.PEOPLE_MAIL_PER_MINUTE,
})
