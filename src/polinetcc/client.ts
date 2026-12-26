import { setTimeout as sleep } from "node:timers/promises"
import { contract, shortCodeValidator, type UrlRecord } from "@polinetwork/polinet.cc"
import { type ApiFetcher, ContractNoBody, initClient } from "@ts-rest/core"
import type { Logger } from "pino"
import { z } from "zod"
import { buildJoinUrl, type PolinetccClient, PolinetccError, type ShortLink } from "./types"

export type PolinetccOptions = {
  /** With the `/api` path, such as the in-cluster address. */
  apiUrl: string
  token: string
  publicUrl: string
  namespace: string
  logger: Pick<Logger, "warn">
  /** For one attempt, the answer's body included. */
  timeoutMs?: number
  /** The same for `sync`, which writes up to 5,000 links in one transaction. */
  syncTimeoutMs?: number
  /** The pause before each further attempt: two pauses are three attempts. */
  retryDelaysMs?: readonly number[]
}

/** The most the API gives in one page. */
const PAGE_SIZE = 100
const MAX_DETAIL = 300

/** The client of the shortener's API, on its published contract. */
export function createPolinetccClient(options: PolinetccOptions): PolinetccClient {
  const { namespace } = options
  const api = initClient(contract, {
    baseUrl: options.apiUrl.replace(/\/+$/, ""),
    baseHeaders: { authorization: `Bearer ${options.token}` },
    api: createFetcher(options),
  })

  return {
    async upsert(code, url, tags) {
      const { body } = expectStatus(
        await api.upsertNamespacedUrl({
          params: { namespace, shortCode: checkCode(code, contract.upsertNamespacedUrl) },
          body: { url, tags },
        }),
        [200, 201]
      )
      return toShortLink(body)
    },

    async remove(code, { signal } = {}) {
      await api.deleteNamespacedUrl({
        params: { namespace, shortCode: checkCode(code, contract.deleteNamespacedUrl) },
        fetchOptions: { signal },
      })
    },

    async sync(entries, { prune, signal }) {
      const urls = entries.map(({ code, url, tags }) => ({ shortCode: code, url, tags }))
      return expectStatus(
        await api.syncNamespace({ params: { namespace }, body: { urls, prune }, fetchOptions: { signal } }),
        [200]
      ).body
    },

    async list({ signal } = {}) {
      // By code: a link added or removed while paging can move another one to a page already read, and show it twice.
      const links = new Map<string, ShortLink>()
      for (let page = 1; ; page++) {
        const { body } = expectStatus(
          await api.getNamespacedUrls({
            params: { namespace },
            query: { page, limit: PAGE_SIZE, sortBy: "short_code", sortOrder: "asc" },
            fetchOptions: { signal },
          }),
          [200]
        )
        for (const record of body.urls) links.set(record.short_code, toShortLink(record))
        if (body.urls.length === 0 || page >= body.pagination.totalPages) return [...links.values()]
      }
    },

    joinUrl: (code) => buildJoinUrl(options, code),
  }
}

/**
 * One request to the API, with a deadline per attempt. Every call the client makes is idempotent, so network errors,
 * timeouts and 5xx are tried again. It returns only the successes the contract declares, with their body validated:
 * ts-rest's own fetcher would let through a page served with 200.
 */
function createFetcher({
  logger,
  timeoutMs = 5_000,
  syncTimeoutMs = 30_000,
  retryDelaysMs = [250, 1_000],
}: PolinetccOptions): ApiFetcher {
  return async ({ route, path, method, headers, body, fetchOptions }) => {
    const operation = `${method} ${route.path}`
    const timeout = route.path === contract.syncNamespace.path ? syncTimeoutMs : timeoutMs
    const cancelled = fetchOptions?.signal

    for (let attempt = 1; ; attempt++) {
      cancelled?.throwIfAborted()
      let answer: { status: number; headers: Headers; text: string } | null = null
      let detail: string
      try {
        const response = await fetch(path, {
          method,
          headers,
          body,
          // The API never redirects: following one could answer with a login page.
          redirect: "manual",
          signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(cancelled ? [cancelled] : [])]),
        })
        answer = { status: response.status, headers: response.headers, text: await response.text() }
        detail = `answered ${answer.status}`
      } catch (error) {
        cancelled?.throwIfAborted()
        detail = networkFailure(error)
      }

      const status = answer?.status ?? null
      if (answer && answer.status < 500) {
        const json = parseJson(answer.text)
        if (answer.status >= 400) {
          throw new PolinetccError("rejected", {
            operation,
            status,
            attempts: attempt,
            detail: `${detail}${apiError(json)}`,
          })
        }
        const parsed = parseSuccess(route.responses[answer.status], json)
        if (parsed) return { status: answer.status, headers: answer.headers, body: parsed.body }
        throw new PolinetccError("unexpected", {
          operation,
          status,
          attempts: attempt,
          detail: `${detail} with a body the contract doesn't have`,
        })
      }

      const delay = retryDelaysMs[attempt - 1]
      logger.warn(
        { operation, attempt, status, detail, retryInMs: delay ?? null },
        delay === undefined ? "[polinet.cc] request failed" : "[polinet.cc] request failed, trying again"
      )
      if (delay === undefined) {
        throw new PolinetccError("unavailable", { operation, status, attempts: attempt, detail })
      }
      await sleep(delay, undefined, { signal: cancelled ?? undefined })
    }
  }
}

/** A path segment is not encoded by ts-rest, so nothing that isn't a code may reach it. */
function checkCode(code: string, route: { method: string; path: string }): string {
  if (shortCodeValidator.safeParse(code).success) return code
  throw new PolinetccError("rejected", {
    operation: `${route.method} ${route.path}`,
    status: null,
    attempts: 0,
    detail: "not a valid short code",
  })
}

/** Narrows an answer to its successes. The fetcher has already thrown on every other status. */
function expectStatus<R extends { status: number }, S extends R["status"]>(
  response: R,
  statuses: readonly S[]
): Extract<R, { status: S }> {
  if ((statuses as readonly number[]).includes(response.status)) return response as Extract<R, { status: S }>
  throw new Error(`Unhandled polinet.cc status ${response.status}`)
}

function parseSuccess(schema: unknown, json: unknown): { body: unknown } | null {
  if (schema === ContractNoBody) return { body: undefined }
  if (typeof schema !== "object" || schema === null || !("safeParse" in schema)) return null
  const result = (schema as z.ZodType).safeParse(json)
  return result.success ? { body: result.data } : null
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** What the API answers with a 4xx: `error` from its handlers, the rest from ts-rest's validation of the request. */
const refusal = z.object({
  error: z.string().optional(),
  message: z.string().optional(),
  bodyErrors: z
    .object({
      issues: z.array(z.object({ path: z.array(z.union([z.string(), z.number()])).default([]), message: z.string() })),
    })
    .nullish(),
})

/** Why the API refused, with the first wrong field: `urls.12.url URL must start with http:// or https://`. */
function apiError(json: unknown): string {
  const { error, message, bodyErrors } = refusal.safeParse(json).data ?? {}
  const issue = bodyErrors?.issues[0]
  const text = error ?? (issue ? `${issue.path.join(".")} ${issue.message}` : message)
  return text ? `: ${text.slice(0, MAX_DETAIL)}` : ""
}

/** The class and code only: a message could quote the request. */
function networkFailure(error: unknown): string {
  if (!(error instanceof Error)) return "network error"
  if (error.name === "TimeoutError") return "timed out"
  const code = (error as { code?: unknown }).code ?? (error.cause as { code?: unknown } | undefined)?.code
  return typeof code === "string" ? `network error (${code})` : `network error (${error.name})`
}

function toShortLink(record: UrlRecord): ShortLink {
  return { code: record.short_code, url: record.original_url, tags: record.tags }
}
