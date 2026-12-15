import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { AssociationMailStaleClaim, AssociationMailStoreError, errorCode } from "./errors"
import type { Claim, ClaimResult, Dispatch } from "./model"
import * as Sql from "./sql"

type StoreError = AssociationMailStoreError
type Stale = AssociationMailStaleClaim

/**
 * The outbox table, one fenced statement per step. A write whose fence no longer matches fails with
 * `AssociationMailStaleClaim`; the worker must then stop working on that row.
 */
export type AssociationMailRepositoryShape = {
  /** Claims the next due row, or closes it as undeliverable when it has no attempt left. */
  readonly claimNext: Effect.Effect<ClaimResult, StoreError>
  /** Closes the claim as `canceled`. */
  readonly skip: (claim: Claim) => Effect.Effect<void, StoreError | Stale>
  /** Gives the attempt back and keeps the row waiting until its lease. */
  readonly pause: (claim: Claim) => Effect.Effect<void, StoreError | Stale>
  /** A failure before the dispatch: backoff, or undeliverable on the last attempt. */
  readonly retryClaim: (claim: Claim) => Effect.Effect<"retried" | "undeliverable", StoreError | Stale>
  /** The dispatch marker, committed before the provider is called. */
  readonly markDispatching: (claim: Claim) => Effect.Effect<Dispatch, StoreError | Stale>
  readonly recordAccepted: (dispatch: Dispatch) => Effect.Effect<void, StoreError | Stale>
  readonly recordRejected: (dispatch: Dispatch) => Effect.Effect<"retried" | "undeliverable", StoreError | Stale>
  readonly recordUnknown: (dispatch: Dispatch) => Effect.Effect<void, StoreError | Stale>
  /** Moves dispatches whose lease expired to `unknown`; how many. */
  readonly sweepExpiredDispatches: Effect.Effect<number, StoreError>
  /** Retention of closed mail and of unknown outcomes; how many unknown outcomes expired. */
  readonly housekeeping: Effect.Effect<{ readonly expired: number }, StoreError>
  readonly confirmationDeliveredRecently: (query: {
    readonly associationId: string
    readonly sub: string
    readonly requestIds: readonly string[]
  }) => Effect.Effect<boolean, StoreError>
}

export class AssociationMailRepository extends Context.Service<
  AssociationMailRepository,
  AssociationMailRepositoryShape
>()("associations/AssociationMailRepository") {
  /** On PostgreSQL, through Drizzle. */
  static readonly layer = (db: Sql.Database) => Layer.succeed(AssociationMailRepository, makeRepository(db))
}

export function makeRepository(db: Sql.Database): AssociationMailRepositoryShape {
  const query = <A>(operation: AssociationMailStoreError["operation"], run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (error) => new AssociationMailStoreError({ operation, code: errorCode(error) }),
    })
  const fenced = (step: Stale["step"], mailId: string) => (changed: boolean) =>
    changed ? Effect.void : Effect.fail(new AssociationMailStaleClaim({ mailId, step }))
  const retried = (step: Stale["step"], mailId: string) => (result: "retried" | "undeliverable" | "stale") =>
    result === "stale" ? Effect.fail(new AssociationMailStaleClaim({ mailId, step })) : Effect.succeed(result)

  return {
    claimNext: Effect.suspend(() => query("claim", () => Sql.claimNext(db, crypto.randomUUID()))),
    skip: (c) => query("skip", () => Sql.skip(db, c)).pipe(Effect.flatMap(fenced("skip", c.id))),
    pause: (c) => query("pause", () => Sql.pause(db, c)).pipe(Effect.flatMap(fenced("pause", c.id))),
    retryClaim: (c) => query("retry", () => Sql.retryClaim(db, c)).pipe(Effect.flatMap(retried("retry", c.id))),
    markDispatching: (c) =>
      query("dispatch", () => Sql.markDispatching(db, c)).pipe(
        Effect.flatMap((d) =>
          d ? Effect.succeed(d) : Effect.fail(new AssociationMailStaleClaim({ mailId: c.id, step: "dispatch" }))
        )
      ),
    recordAccepted: (d) =>
      query("record", () => Sql.recordAccepted(db, d)).pipe(Effect.flatMap(fenced("record", d.id))),
    recordRejected: (d) =>
      query("record", () => Sql.recordRejected(db, d)).pipe(Effect.flatMap(retried("record", d.id))),
    recordUnknown: (d) => query("record", () => Sql.recordUnknown(db, d)).pipe(Effect.flatMap(fenced("record", d.id))),
    sweepExpiredDispatches: query("sweep", () => Sql.sweepExpiredDispatches(db)),
    housekeeping: query("housekeeping", () => Sql.housekeeping(db)),
    confirmationDeliveredRecently: (q) => query("duplicateCheck", () => Sql.confirmationDeliveredRecently(db, q)),
  }
}
