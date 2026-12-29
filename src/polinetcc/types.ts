import type { SyncResult } from "@polinetwork/polinet.cc"

export type ShortLinkInput = { code: string; url: string; tags: string[] }

/** A link as the shortener has it: the code in upper case, whatever case it was written in. */
export type ShortLink = ShortLinkInput

/**
 * One namespace on polinet.cc, the groups' or the blog's. Codes are case-insensitive, and every write can be repeated safely. Each method
 * rejects with a {@link PolinetccError}, or with the reason of `signal` once that is aborted: a write may then have
 * arrived or not.
 */
export type PolinetccClient = {
  /** Creates the link, or replaces its target and tags. Its clicks are kept. */
  upsert(code: string, url: string, tags: string[]): Promise<ShortLink>
  /** Deletes the link. One that doesn't exist is not an error. */
  remove(code: string, options?: { signal?: AbortSignal }): Promise<void>
  /**
   * Upserts every entry, all or nothing, at most 5,000. With `prune` it also deletes **every other link** of the
   * namespace, so an empty list empties it.
   */
  sync(entries: ShortLinkInput[], options: { prune: boolean; signal?: AbortSignal }): Promise<SyncResult>
  /** Every link of the namespace, by code. */
  list(options?: { signal?: AbortSignal }): Promise<ShortLink[]>
  /** The public URL of a code. The only place that builds one; it doesn't check that the link exists. */
  joinUrl(code: string): string
}

/**
 * - `rejected`: the request is wrong (4xx, or a code that can't be one). Sending it again gives the same answer.
 * - `unavailable`: no answer in time, or a 5xx, on every attempt.
 * - `unexpected`: an answer that isn't the shortener's API, such as a redirect or a page.
 */
export type PolinetccFailure = "rejected" | "unavailable" | "unexpected"

export class PolinetccError extends Error {
  readonly kind: PolinetccFailure
  /** Method and path template, such as `PUT /namespaces/:namespace/urls/:shortCode`. */
  readonly operation: string
  /** The last HTTP status, or null when no answer came. */
  readonly status: number | null
  readonly attempts: number

  constructor(
    kind: PolinetccFailure,
    failure: { operation: string; status: number | null; attempts: number; detail: string }
  ) {
    super(`polinet.cc ${failure.operation} ${kind} after ${failure.attempts} attempt(s): ${failure.detail}`)
    this.name = "PolinetccError"
    this.kind = kind
    this.operation = failure.operation
    this.status = failure.status
    this.attempts = failure.attempts
  }
}

export function buildJoinUrl({ publicUrl, namespace }: { publicUrl: string; namespace: string }, code: string): string {
  return `${publicUrl.replace(/\/+$/, "")}/${namespace}/${code}`
}
