import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as References from "effect/References"

/**
 * A worker that dies hard (exit code 137, nothing finalized) during a drain: `before-marker` in the checks, after the
 * claim committed; `after-marker` in the provider call, after the dispatch marker committed. Run by
 * tests/association-delivery-postgres.fixture.ts against its database (`CRASH_DB`).
 */
Object.assign(process.env, {
  NODE_ENV: "test",
  LOG_LEVEL: "silent",
  DB_HOST: "127.0.0.1",
  DB_PORT: process.env.SEED_TEST_DB_PORT,
  DB_USER: "seed_test",
  DB_PASS: "seed_test",
  DB_NAME: "unused",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
})
const { SQL } = await import("bun")
const { drizzle } = await import("drizzle-orm/bun-sql")
const { AssociationDelivery } = await import("@/associations/delivery/service")
const { AssociationMailProvider } = await import("@/associations/delivery/provider")
const { AssociationMailRecipients } = await import("@/associations/delivery/recipients")
const { AssociationMailRepository } = await import("@/associations/delivery/repository")

const where = process.argv[2]
const client = new SQL({
  hostname: "127.0.0.1",
  port: Number(process.env.SEED_TEST_DB_PORT),
  username: "seed_test",
  password: "seed_test",
  database: process.env.CRASH_DB,
})
const die = () => process.exit(137)
const layer = AssociationDelivery.layerWithoutDependencies.pipe(
  Layer.provide(
    Layer.mergeAll(
      AssociationMailRepository.layer(drizzle({ client }) as never),
      Layer.succeed(AssociationMailRecipients, {
        check: (claim) =>
          where === "before-marker" ? Effect.sync(die) : Effect.succeed({ _tag: "Deliver" as const, mail: claim.mail }),
      }),
      AssociationMailProvider.layer(async () => die())
    )
  )
)
await Effect.runPromise(
  Effect.gen(function* () {
    return yield* (yield* AssociationDelivery).drain()
  }).pipe(Effect.provide(layer), Effect.provideService(References.MinimumLogLevel, "None"))
)
// Reaching this line means the worker did not crash where it was told to.
process.exit(3)
