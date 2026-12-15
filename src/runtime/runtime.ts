import * as Cause from "effect/Cause"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import type { DB } from "@/db"
import type { AssociationDelivery, AssociationDeliveryMode, AssociationDeliveryRuntime } from "./association-delivery"
import type { ProcessLog } from "./lifecycle"
import { AssociationMailer, Database, Log, RuntimeConfig } from "./services"

/** What every Effect program in this process can use. */
export type BaseServices = Database | Log | RuntimeConfig | AssociationMailer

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
  readonly mailer: AssociationMailer["Service"]
  readonly associationDeliveryMode: AssociationDeliveryMode
  /** Built only in `effect` mode. */
  readonly associationDelivery: Layer.Layer<AssociationDelivery, unknown, BaseServices>
}): Promise<ProcessRuntime> {
  const base = Layer.mergeAll(
    Layer.succeed(Database, deps.db),
    Layer.succeed(Log, deps.log),
    Layer.succeed(RuntimeConfig, { associationDeliveryMode: deps.associationDeliveryMode }),
    Layer.succeed(AssociationMailer, deps.mailer)
  )
  if (deps.associationDeliveryMode === "effect") {
    const runtime = await warm(ManagedRuntime.make(Layer.provideMerge(deps.associationDelivery, base)))
    return { runtime, associationDelivery: runtime }
  }
  return { runtime: await warm(ManagedRuntime.make(base)), associationDelivery: null }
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
