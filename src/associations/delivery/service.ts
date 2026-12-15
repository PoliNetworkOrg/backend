import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as FiberSet from "effect/FiberSet"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import type { AssociationMailStaleClaim, AssociationMailStoreError } from "./errors"
import { type Claim, type Dispatch, type DrainResult, emptyDrainResult, type ProviderOutcome } from "./model"
import { FINALIZE_TIMEOUT_SECONDS, LATE_OUTCOME_SECONDS, MAX_CLAIMS_PER_DRAIN, SEND_TIMEOUT_SECONDS } from "./policy"
import { AssociationMailProvider, type AssociationMailSender } from "./provider"
import { AssociationMailRecipients, type RecipientSources } from "./recipients"
import { AssociationMailRepository } from "./repository"
import type { Database } from "./sql"

/**
 * Association mail delivery with delivery states (`ASSOCIATION_DELIVERY_MODE=effect`). `drain` claims up to 20 due
 * rows, one at a time, and answers counts only. It never fails: a database failure is counted, and the rows it touched
 * are left to their lease. It is not retried as a whole: each row has its own attempts.
 *
 * A row is claimed (`leased`, attempt counted, committed), checked afresh, marked `dispatching` (committed), then sent.
 * The provider's answer closes it (`delivered`), retries it (`pending`, a definite rejection) or sets it aside
 * (`unknown`: a timeout, a lost answer, an interruption, a failure to record the acceptance). An unknown outcome is
 * never sent again automatically; an operator resolves it. Every write is fenced (see `./model.ts`), across processes.
 */
export class AssociationDelivery extends Context.Service<
  AssociationDelivery,
  { readonly drain: () => Effect.Effect<DrainResult> }
>()("associations/AssociationDelivery") {
  /** The service on its three ports: the repository, the recipient checks and the provider. */
  static readonly layerWithoutDependencies = Layer.effect(
    AssociationDelivery,
    Effect.gen(function* () {
      return makeDelivery({
        repository: yield* AssociationMailRepository,
        recipients: yield* AssociationMailRecipients,
        provider: yield* AssociationMailProvider,
        // Watches answers that arrive after the send timeout; interrupted when the layer is released.
        late: yield* FiberSet.make<void, never>(),
      })
    })
  )

  /** The live service: PostgreSQL through Drizzle, the registry for the checks, and the email sender. */
  static readonly layer = (live: { db: Database; sources: RecipientSources; sender: AssociationMailSender }) =>
    AssociationDelivery.layerWithoutDependencies.pipe(
      Layer.provide(
        Layer.mergeAll(AssociationMailRecipients.layer(live.sources), AssociationMailProvider.layer(live.sender))
      ),
      Layer.provide(AssociationMailRepository.layer(live.db))
    )

  /** For callers' tests: `drain` answers what `drain` returns, by default empty counts, and sends nothing. */
  static readonly layerFake = (drain: () => Effect.Effect<DrainResult> = () => Effect.succeed(emptyDrainResult)) =>
    Layer.succeed(AssociationDelivery, { drain })
}

type Ports = {
  readonly repository: typeof AssociationMailRepository.Service
  readonly recipients: typeof AssociationMailRecipients.Service
  readonly provider: typeof AssociationMailProvider.Service
  readonly late: FiberSet.FiberSet<void, never>
}

type Counts = { -readonly [K in keyof DrainResult]: number }

/**
 * A short database write that must not be cut by an interruption, and must not hold one up for long either: it runs
 * uninterruptibly for at most `FINALIZE_TIMEOUT_SECONDS`. `None` when it did not finish in time.
 */
const finalize = <A, E>(write: Effect.Effect<A, E>) =>
  Effect.uninterruptible(Effect.timeoutOption(Effect.result(write), `${FINALIZE_TIMEOUT_SECONDS} seconds`))

export function makeDelivery({ repository, recipients, provider, late }: Ports) {
  /** Sets a dispatch aside as unknown; if even that cannot be written, the sweep does it once the lease expires. */
  const setAside = (dispatch: Dispatch, counts: Counts) =>
    finalize(repository.recordUnknown(dispatch)).pipe(
      Effect.tap((written) =>
        Effect.sync(() => {
          counts.unknown++
          if (Option.isNone(written) || Result.isFailure(written.value)) counts.errors++
        })
      ),
      Effect.tap(() => Effect.logWarning("Association mail outcome unknown").pipe(Effect.annotateLogs(log(dispatch))))
    )

  /** An answer that came after the timeout, matched to its attempt by the fence, for a bounded time. */
  const watchLate = (dispatch: Dispatch, answer: Deferred.Deferred<ProviderOutcome>) =>
    Deferred.await(answer).pipe(
      Effect.timeoutOption(`${LATE_OUTCOME_SECONDS} seconds`),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (outcome) =>
            outcome._tag === "Accepted"
              ? finalize(repository.recordAccepted(dispatch)).pipe(
                  Effect.tap(() =>
                    Effect.logInfo("Association mail accepted late").pipe(Effect.annotateLogs(log(dispatch)))
                  )
                )
              : outcome._tag === "Rejected"
                ? finalize(repository.recordRejected(dispatch))
                : Effect.void,
        })
      ),
      Effect.asVoid
    )

  const dispatch = (claim: Claim, mail: Parameters<typeof provider.send>[0], counts: Counts) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const dispatch = yield* restore(repository.markDispatching(claim))
        const answer = yield* Deferred.make<ProviderOutcome>()
        const outcome = yield* restore(
          provider.send(mail, answer).pipe(Effect.timeoutOption(`${SEND_TIMEOUT_SECONDS} seconds`))
        ).pipe(Effect.onInterrupt(() => setAside(dispatch, counts)))
        if (Option.isNone(outcome)) {
          // The request was aborted; a sender that ignores the abort may still answer.
          yield* setAside(dispatch, counts)
          yield* FiberSet.run(late, watchLate(dispatch, answer))
          return
        }
        const answered = outcome.value
        if (answered._tag === "Ambiguous") return yield* setAside(dispatch, counts)
        const recorded = yield* finalize(
          answered._tag === "Accepted"
            ? repository.recordAccepted(dispatch).pipe(Effect.as("delivered" as const))
            : repository.recordRejected(dispatch)
        )
        if (Option.isSome(recorded) && Result.isSuccess(recorded.value)) {
          counts[recorded.value.success]++
          return
        }
        // No other worker can hold this attempt: a failed fence means an operator already resolved it.
        if (
          Option.isSome(recorded) &&
          Result.isFailure(recorded.value) &&
          recorded.value.failure._tag === "AssociationMailStaleClaim"
        ) {
          counts.stale++
          return
        }
        // The answer could not be recorded: an acceptance that is not saved is an unknown outcome. If setting it aside
        // fails too, the row stays `dispatching` and the sweep sets it aside once the lease expires.
        counts.errors++
        yield* setAside(dispatch, counts)
      })
    )

  const attempt = (claim: Claim, counts: Counts) =>
    Effect.gen(function* () {
      const checked = yield* Effect.result(recipients.check(claim))
      if (Result.isFailure(checked)) {
        // Nothing was sent: the current retry policy applies.
        yield* Effect.logWarning("Association mail check failed").pipe(
          Effect.annotateLogs({ mailId: claim.id, error: checked.failure._tag })
        )
        counts[yield* repository.retryClaim(claim)]++
        return
      }
      const decision = checked.success
      if (decision._tag === "Skip") {
        yield* repository.skip(claim)
        counts.skipped++
      } else if (decision._tag === "Pause") {
        yield* repository.pause(claim)
        counts.paused++
      } else yield* dispatch(claim, decision.mail, counts)
    }).pipe(
      Effect.catchTags({
        AssociationMailStaleClaim: (stale: AssociationMailStaleClaim) =>
          Effect.suspend(() => {
            counts.stale++
            return Effect.logInfo("Association mail claim lost").pipe(
              Effect.annotateLogs({ mailId: stale.mailId, step: stale.step })
            )
          }),
        AssociationMailStoreError: (error: AssociationMailStoreError) =>
          Effect.suspend(() => storeFailed(counts, error)).pipe(Effect.annotateLogs({ mailId: claim.id })),
      })
    )

  const storeFailed = (counts: Counts, error: AssociationMailStoreError) => {
    counts.errors++
    return Effect.logError("Association mail store failed").pipe(
      Effect.annotateLogs({ operation: error.operation, code: error.code })
    )
  }

  const drain = Effect.fn("AssociationDelivery.drain")(function* () {
    const counts: Counts = { ...emptyDrainResult }
    const housekeeping = yield* Effect.result(repository.housekeeping)
    if (Result.isSuccess(housekeeping)) counts.expired += housekeeping.success.expired
    else yield* storeFailed(counts, housekeeping.failure)
    const swept = yield* Effect.result(repository.sweepExpiredDispatches)
    if (Result.isSuccess(swept)) counts.recovered += swept.success
    else yield* storeFailed(counts, swept.failure)
    for (let n = 0; n < MAX_CLAIMS_PER_DRAIN; n++) {
      const next = yield* Effect.result(repository.claimNext)
      if (Result.isFailure(next)) {
        yield* storeFailed(counts, next.failure)
        break
      }
      if (next.success._tag === "Empty") break
      if (next.success._tag === "Exhausted") {
        counts.undeliverable++
        continue
      }
      counts.claimed++
      yield* attempt(next.success.claim, counts)
    }
    return counts as DrainResult
  })

  return { drain }
}

const log = (d: Dispatch) => ({ mailId: d.id, attemptId: d.attemptId, attempts: d.attempts })
