import {
  associationCredits,
  associationEvents,
  associationHome,
  associationIdentity,
  associationPortal,
  associationPromotions,
  deliverAssociationRoles,
} from "@/associations"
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
import { tgRouter } from "./tg"
import { waRouter } from "./wa"
import { webRouter } from "./web"

/**
 * This is the primary router for your server.
 *
 * All routers added in /api/routers should be manually added here.
 */
export const appRouter = createTRPCRouter({
  associationPortal: createAssociationRouter(associationPortal, associationIdentity, deliverAssociationRoles, {
    promotions: associationPromotions,
    home: associationHome,
    events: associationEvents,
    credits: associationCredits,
  }),
  audit: auditRouter,
  azure: azureRouter,
  esign: esignRouter,
  groups: groupsRouter,
  me: meRouter,
  people: peopleRouter,
  regulations: regulationsRouter,
  soci: sociRouter,
  tg: tgRouter,
  wa: waRouter,
  web: webRouter,
})

// export type definition of API
export type AppRouter = typeof appRouter
