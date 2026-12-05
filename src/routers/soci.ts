import { people } from "@/people"
import { soci } from "@/soci"
import { createSociRouter } from "@/soci/router"

export const sociRouter = createSociRouter(soci, { volunteerOf: (...args) => people.volunteerOf(...args) })
