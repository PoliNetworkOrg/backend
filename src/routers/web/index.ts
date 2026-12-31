import { postsRouter } from "@/posts"
import { projectPortalRouter } from "@/projects"
import { createTRPCRouter } from "@/trpc"
import { reports } from "../web/reports"
import acknowledgements from "./acknowledgements"
import associations from "./associations"
import { contentCounts } from "./content-counts"
import documents from "./documents"
import faqs from "./faqs"
import freshman from "./freshman"
import guides_matricole from "./guides_matricole"
import projects from "./projects"

export const webRouter = createTRPCRouter({
  acknowledgements,
  associations,
  contentCounts,
  documents,
  faqs,
  freshman,
  posts: postsRouter,
  projects,
  projectPortal: projectPortalRouter,
  guides_matricole,
  reports,
})
