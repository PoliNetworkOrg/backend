/**
 * The process under test. The harness bundles this file inside the checkout of each revision (build.ts), so every
 * `@/` import is that revision's code, and runs it with NODE_ENV=production: no development delay, production bundle.
 *
 *   bun host.js prepare <dataset> <shape-json>   migrate and seed an empty database, then exit
 *   bun host.js serve                            serve the app router on 127.0.0.1, print a ready line, run until killed
 *
 * Identities are synthetic and hold every permission (like the study): the benchmark measures work, not policy.
 * Never point it at a database that is not a disposable benchmark copy.
 */
import type { Actor } from "@polinetwork/auth-kit"
import { fetchRequestHandler } from "@trpc/server/adapters/fetch"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import { DB, SCHEMA } from "@/db"
import { SCOPE } from "@/idp/policies"
import { appRouter } from "@/routers"
import type { Context } from "@/trpc"
import { messageContext, tgMessagesCipher } from "@/utils/messages"
import { encryptUser } from "@/utils/users"
import type { BenchActor, DatasetName, DatasetShape } from "./scenarios"
import { seedDataset } from "./seed"

const ACTORS: Record<BenchActor, { actor: Actor; scopes: string[] }> = {
  web: { actor: { kind: "service", client: "bench-website" }, scopes: [SCOPE.publicRead] },
  bot: { actor: { kind: "service", client: "bench-bot" }, scopes: [SCOPE.tgRead, SCOPE.publicRead] },
  ingest: { actor: { kind: "service", client: "bench-bot" }, scopes: [SCOPE.tgIngest] },
  admin: {
    actor: { kind: "user", client: "bench-admin", sub: "bench-admin", telegramId: null },
    scopes: [SCOPE.admin],
  },
}

const access = {
  has: () => true,
  current: () => null,
  subjectBySub: () => null,
  subjectByTelegramId: () => null,
  status: () => ({ state: "fresh" }),
} as unknown as NonNullable<Context["access"]>

function context(request: Request): Context {
  const who = ACTORS[(request.headers.get("x-bench-actor") ?? "web") as BenchActor] ?? ACTORS.web
  return {
    auth: { kind: "token", actor: who.actor, scopes: new Set(who.scopes) },
    access,
    requestId: crypto.randomUUID(),
  }
}

const procedures = Object.keys((appRouter as unknown as { _def: { procedures: object } })._def.procedures)
const [mode, dataset, shapeJson] = process.argv.slice(2)

if (mode === "prepare") {
  // A revision that migrates on import (before the pre-deploy migration) has already migrated; a later one has not.
  // Drizzle's migrator keeps the same bookkeeping as the backend's runner and runs every revision's ./drizzle (the cwd
  // is the checkout), so it is a no-op on the first and migrates the second.
  await migrate(DB, { migrationsFolder: "./drizzle" })
  const client = DB.$client
  await seedDataset(
    {
      unsafe: (query, params) => client.unsafe(query, params as never[]),
      insertUsers: async (ids) => {
        const rows = await Promise.all(
          ids.map((id) =>
            encryptUser({
              id,
              firstName: "Sample",
              lastName: "Student",
              username: `sample_${id}`,
              isBot: false,
              langCode: "it",
            })
          )
        )
        await DB.insert(SCHEMA.TG.users).values(rows)
      },
      insertMessages: async (rows) => {
        await DB.insert(SCHEMA.TG.messages).values(
          rows.map((row) => ({ ...row, message: tgMessagesCipher.encrypt("x".repeat(80), messageContext(row)) }))
        )
      },
    },
    dataset as DatasetName,
    JSON.parse(shapeJson ?? "{}") as DatasetShape
  )
  await client.close()
  process.exit(0)
} else if (mode === "serve") {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 255,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/__bench/rss")
        // maxRSS is in kilobytes, as in Node.
        return Response.json({
          peakRssBytes: process.resourceUsage().maxRSS * 1024,
          rssBytes: process.memoryUsage().rss,
        })
      return fetchRequestHandler({
        req: request,
        router: appRouter,
        endpoint: "/rpc",
        createContext: () => context(request),
      })
    },
  })
  console.log(JSON.stringify({ bench: "ready", port: server.port, procedures }))
} else {
  console.error("Usage: host.js prepare <dataset> <shape-json> | serve")
  process.exit(2)
}
