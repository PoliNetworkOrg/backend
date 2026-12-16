import * as Cause from "effect/Cause"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as References from "effect/References"
import type { AssociationDelivery } from "@/associations/delivery/service"
import type { DB } from "@/db"
import type { AssociationDeliveryMode, AssociationDeliveryRuntime } from "./association-delivery"
import { summarizeError } from "./failure"
import type { ProcessLog } from "./lifecycle"
import { Database, Log, RuntimeConfig } from "./services"

/** What every Effect program in this process can use. */
export type BaseServices = Database | Log | RuntimeConfig

export type ProcessRuntime = {
  readonly runtime: ManagedRuntime.ManagedRuntime<BaseServices, unknown>
  /** The same runtime, with the delivery service: `effect` mode only. */
  readonly associationDelivery: AssociationDeliveryRuntime | null
}

/**
 * Builds the process's one `ManagedRuntime` from handles the process already owns, and warms it: a layer that cannot
 * be built (the delivery service in `effect` mode) fails startup here, before readiness, and what it acquired is
 * released. Tests pass fakes for every dependency.
 */
export async function startProcessRuntime(deps: {
  readonly db: typeof DB
  readonly log: ProcessLog
  readonly associationDeliveryMode: AssociationDeliveryMode
  /**
   * The `AssociationDelivery` layer (src/associations/delivery/service.ts), loaded and built only in `effect` mode: the
   * live one is `AssociationDeliveryLive` from `@/associations`.
   */
  readonly associationDelivery: () =>
    | Layer.Layer<AssociationDelivery, unknown, BaseServices>
    | Promise<Layer.Layer<AssociationDelivery, unknown, BaseServices>>
}): Promise<ProcessRuntime> {
  const base = Layer.mergeAll(
    Layer.succeed(Database, deps.db),
    Layer.succeed(Log, deps.log),
    Layer.succeed(RuntimeConfig, { associationDeliveryMode: deps.associationDeliveryMode }),
    Logger.layer([processLogger(deps.log)])
  )
  if (deps.associationDeliveryMode === "effect") {
    const delivery = await deps.associationDelivery()
    const runtime = await warm(ManagedRuntime.make(Layer.provideMerge(delivery, base)))
    return { runtime, associationDelivery: runtime }
  }
  return { runtime: await warm(ManagedRuntime.make(base)), associationDelivery: null }
}

/**
 * Writes Effect's log calls to the process logger instead of the console: the message's strings and the fiber's log
 * annotations (ids, steps, codes). A cause is reduced to its class and code, like every error at the process boundary.
 */
export function processLogger(log: ProcessLog) {
  return Logger.make<unknown, void>(({ message, logLevel, cause, fiber }) => {
    const parts = Array.isArray(message) ? message : [message]
    const text = parts.filter((part) => typeof part === "string" || typeof part === "number").join(" ")
    const details: Record<string, unknown> = { ...fiber.getRef(References.CurrentLogAnnotations) }
    if (cause.reasons.length > 0) details.error = summarizeError(Cause.squash(cause))
    if (logLevel === "Fatal" || logLevel === "Error") log.error(details, text)
    else if (logLevel === "Warn") log.warn(details, text)
    else log.info(details, text)
  })
}

async function warm<R, E>(runtime: ManagedRuntime.ManagedRuntime<R, E>) {
  try {
    await runtime.context()
    return runtime
  } catch (error) {
    await runtime.dispose()
    throw Cause.isCause(error) ? Cause.squash(error) : error
  }
}
