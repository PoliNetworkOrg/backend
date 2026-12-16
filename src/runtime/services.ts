import * as Context from "effect/Context"
import type { AssociationDeliveryMode } from "@/associations/delivery/mode"
import type { DB } from "@/db"
import type { ProcessLog } from "./lifecycle"

/**
 * The services the process runtime gives to Effect code. Each wraps a handle the process already owns and releases:
 * the runtime never opens a second pool or client, and its own disposal closes none of them.
 */

/** The Drizzle handle of `@/db`, on the process's one PostgreSQL pool. */
export class Database extends Context.Service<Database, typeof DB>()("backend/runtime/Database") {}

/** The process logger (pino). Effect's own log calls (`Effect.logInfo`...) are written to it too. */
export class Log extends Context.Service<Log, ProcessLog>()("backend/runtime/Log") {}

/** Settings read once at startup. Nothing here depends on the clock. */
export class RuntimeConfig extends Context.Service<
  RuntimeConfig,
  { readonly associationDeliveryMode: AssociationDeliveryMode }
>()("backend/runtime/RuntimeConfig") {}
