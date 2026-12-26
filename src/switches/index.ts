import { DB } from "@/db"
import { logger } from "@/logger"
import { createDeletions } from "./deletions"
import { SWITCHES } from "./registry"
import { createSwitches } from "./service"
import { createSwitchPgStore } from "./store-pg"

/** This process's switches. `src/server.ts` starts them; until then each has its default. */
export const switches = createSwitches({
  registry: SWITCHES,
  deletions: createDeletions(DB.$client),
  store: createSwitchPgStore(DB),
  log: logger,
  now: () => new Date(),
})
