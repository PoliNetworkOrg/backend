import * as Effect from "effect/Effect"
import * as References from "effect/References"
import type { RecipientSources } from "@/associations/delivery/recipients"
import { AssociationDelivery } from "@/associations/delivery/service"
import type { Database } from "@/associations/delivery/sql"
import type { Mail } from "@/associations/service"

/**
 * One drain of the delivery-state worker, with the legacy outbox's signature: the PostgreSQL suites that test the outbox
 * run against both implementations (`ASSOCIATION_OUTBOX=effect`). A fresh layer per call, as a worker that restarts.
 */
export function drainWithEffect(
  db: Database,
  store: RecipientSources["store"],
  send: (mail: Mail, signal: AbortSignal) => Promise<unknown>,
  resolveEventInvite?: RecipientSources["resolveEventInvite"]
) {
  return Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* AssociationDelivery).drain()
    }).pipe(
      Effect.provide(AssociationDelivery.layer({ db, sources: { store, resolveEventInvite }, sender: send })),
      Effect.provideService(References.MinimumLogLevel, "None")
    )
  )
}
