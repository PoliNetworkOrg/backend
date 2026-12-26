import { createTRPCRouter } from "@/trpc"
import exams from "./exams"
import labels from "./labels"
import { search } from "./search"
import shortLinks from "./short-links"
import suggestions from "./suggestions"

export const groupsRouter = createTRPCRouter({
  exams,
  labels,
  search,
  shortLinks,
  suggestions,
})
