import {
  associationCredits,
  associationDeliveryOperator,
  associationEvents,
  associationHome,
  associationIdentity,
  associationPortal,
  associationPromotions,
  reserveLogoUpload,
  reservePosterUpload,
  supportContacts,
} from "@/associations"
import { createAssociationCreditRouter } from "@/associations/credits-router"
import { createAssociationEventRouter } from "@/associations/events-router"
import { createAssociationPromotionRouter } from "@/associations/promotions-router"
import { createAssociationRouter } from "@/associations/router"
import { createTRPCRouter } from "@/trpc"
import { auditRouter } from "./audit"
import { azureRouter } from "./azure"
import { esignRouter } from "./esign"
import { groupsRouter } from "./groups"
import { meRouter } from "./me"
import { peopleRouter } from "./people"
import { regulationsRouter } from "./regulations"
import { sociRouter } from "./soci"
import { switchesRouter } from "./switches"
import { tgRouter } from "./tg"
import { waRouter } from "./wa"
import { webRouter } from "./web"

/**
 * This is the primary router for your server.
 *
 * All routers added in /api/routers should be manually added here.
 */
export const appRouter = createTRPCRouter({
  associationCredits: createAssociationCreditRouter(associationCredits, associationIdentity),
  associationEvents: createAssociationEventRouter(associationEvents, associationIdentity, reservePosterUpload),
  associationPortal: createAssociationRouter(
    associationPortal,
    associationIdentity,
    reserveLogoUpload,
    supportContacts,
    associationDeliveryOperator,
    associationHome
  ),
  associationPromotions: createAssociationPromotionRouter(
    associationPromotions,
    associationIdentity,
    reservePosterUpload
  ),
  audit: auditRouter,
  azure: azureRouter,
  esign: esignRouter,
  groups: groupsRouter,
  me: meRouter,
  people: peopleRouter,
  regulations: regulationsRouter,
  soci: sociRouter,
  switches: switchesRouter,
  tg: tgRouter,
  wa: waRouter,
  web: webRouter,
})

// export type definition of API
export type AppRouter = typeof appRouter
