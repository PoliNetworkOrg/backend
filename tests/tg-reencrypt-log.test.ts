import { DrizzleQueryError } from "drizzle-orm"
import pino from "pino"
import { beforeAll, describe, expect, it } from "vitest"

Object.assign(process.env, {
  NODE_ENV: "test",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "tg_reencrypt_log_test",
})

let loggableError: typeof import("@/tg/reencrypt").loggableError

beforeAll(async () => {
  ;({ loggableError } = await import("@/tg/reencrypt"))
})

/** The JSON line pino writes for `{ error: loggableError(error) }`, as the re-encryption job logs it. */
function logged(error: unknown) {
  const lines: string[] = []
  pino({ level: "info" }, { write: (line: string) => lines.push(line) }).error(
    { error: loggableError(error) },
    "failed"
  )
  return lines.join("")
}

/** Shaped like Bun's PostgresError: its message and `where` can quote the query's parameters. */
function postgresError(message: string, fields: Record<string, string>) {
  return Object.assign(new Error(message), { name: "PostgresError", ...fields })
}

describe("loggableError", () => {
  const legacy = "000000000000000000000000:61da98a54e6fe3ed:d1022c00112233445566778899aabbcc"
  const sealed = "v2.k1.1aWPPT79AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"

  it("logs a failed query by its codes, without the query, its parameters or the messages", () => {
    const cause = postgresError(`invalid input syntax for type integer: "${legacy}"`, {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "22P02",
      severity: "ERROR",
      routine: "pg_strtoint32_safe",
      where: `unnamed portal parameter $1 = '${legacy}'`,
    })
    const error = new DrizzleQueryError('update "tg_users" set "username" = $1 where ...', [sealed, 2, legacy], cause)

    expect(loggableError(error)).toEqual({
      query: true,
      name: "PostgresError",
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "22P02",
      severity: "ERROR",
      routine: "pg_strtoint32_safe",
    })
    const line = logged(error)
    expect(line).not.toContain(legacy)
    expect(line).not.toContain(sealed)
    expect(line).not.toMatch(/params|tg_users|invalid input/)
  })

  it("keeps only the codes of a database error thrown outside a query", () => {
    const error = postgresError("Connection closed", { code: "ERR_POSTGRES_CONNECTION_CLOSED" })
    expect(loggableError(error)).toEqual({
      query: false,
      name: "PostgresError",
      code: "ERR_POSTGRES_CONNECTION_CLOSED",
    })
  })

  it("keeps the message of other errors, which carry no values", () => {
    expect(loggableError(new TypeError("x is not a function"))).toEqual({
      query: false,
      name: "TypeError",
      message: "x is not a function",
    })
    expect(loggableError("thrown string")).toEqual({ query: false, type: "string" })
  })
})
