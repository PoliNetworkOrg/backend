import { createHash } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

/**
 * Fetches Politecnico's public pages one at a time, politely, for the scripts that import from them (see README.md).
 *
 * The manifesti sit behind an AWS WAF JavaScript challenge: a plain GET answers `202` with
 * `x-amzn-waf-action: challenge` and an empty body. By default the fetcher runs a headless Chromium (Playwright): it
 * passes the challenge once in a real page, then requests the pages through the same browser context, so the WAF's
 * cookie is reused and each page costs one request. Pages come back as the raw HTML the server sent, as a plain fetch
 * would return it, for the parsers in `src/polimi/`.
 *
 * Only a `200` with a body is a page. A challenge fails with a {@link WafChallengeError}, never as an empty page.
 */

/** `robots.txt` on onlineservices.polimi.it asks for `Crawl-delay: 5`. */
export const CRAWL_DELAY_MS = 5_000
export const USER_AGENT =
  "Mozilla/5.0 (compatible; PoliNetwork-polimi-import/1.0; +https://github.com/PoliNetworkOrg/backend/tree/main/scripts/polimi-courses)"

export type PageRequest = { method: "GET" | "POST"; url: string; form?: Record<string, string> }
export type PageResponse = { status: number; headers: Record<string, string>; body: string }

/** One way to send a request: the headless browser, or a plain fetch. */
export type Transport = {
  request(request: PageRequest, timeoutMs: number): Promise<PageResponse>
  /** Passes the WAF challenge in a real page, so later requests carry its cookie. A plain fetch can't. */
  solveChallenge?(request: PageRequest, timeoutMs: number): Promise<void>
  close(): Promise<void>
}

/** A failure that another try, or the next page, won't fix: the run should stop instead of noting it and going on. */
export class FatalFetchError extends Error {
  override name = "FatalFetchError"
}
/** AWS WAF answered instead of the site. */
export class WafChallengeError extends FatalFetchError {
  override name = "WafChallengeError"
}
/** The headless browser crashed or was closed: every later request would fail the same way. */
export class BrowserClosedError extends FatalFetchError {
  override name = "BrowserClosedError"
}
/** A page asked of a cache-only fetcher (`cacheOnly`) that the cache doesn't have. */
export class NotCachedError extends Error {
  override name = "NotCachedError"
}
export class HttpError extends Error {
  override name = "HttpError"
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
  }
}

export type ResponseKind =
  /** A page. */
  | "page"
  /** AWS WAF answered instead of the site: a challenge (202), a CAPTCHA (405) or a block. */
  | "waf"
  /** The site answers 500 now and then: worth another try. */
  | "retry"
  /** Anything else: a redirect, a 4xx, a 200 without a body. */
  | "error"

/** The `x-amzn-waf-action` header (`challenge`, `captcha`, `block`), which AWS WAF adds when it answers itself. */
export const wafAction = (headers: Record<string, string>) =>
  Object.entries(headers).find(([name]) => name.toLowerCase() === "x-amzn-waf-action")?.[1]

export function classifyResponse({ status, headers, body }: PageResponse): ResponseKind {
  // The site's own pages never answer 202: whatever its body, it's the challenge, even without the header.
  if (wafAction(headers) || status === 202) return "waf"
  if (status >= 500) return "retry"
  if (status === 200 && body.trim()) return "page"
  return "error"
}

function describe(response: PageResponse) {
  const action = wafAction(response.headers)
  const body = response.body.trim() ? `${response.body.length}-character body` : "empty body"
  return `HTTP ${response.status}${action ? `, x-amzn-waf-action: ${action}` : ""}, ${body}`
}

export type FetcherOptions = {
  /** Wait at least this long after one request before sending the next. */
  delayMs?: number
  /** Per request. */
  timeoutMs?: number
  /** Tries for a 5xx or a network error, each one waiting longer. A {@link FatalFetchError} isn't tried again. */
  attempts?: number
  /**
   * Keeps each page under this directory, so a re-run reads it from disk instead of the site. Every `200` with a body is
   * kept: the caller {@link PageFetcher.reject}s one that turns out to be wrong.
   */
  cacheDir?: string
  /** Reads pages from `cacheDir` only: one it doesn't have fails with a {@link NotCachedError}, and the site is never asked. */
  cacheOnly?: boolean
  /** Called for each page asked of the site, once whatever its retries; not for pages read from the cache. */
  onRequest?: (request: PageRequest) => void
  log?: (message: string) => void
  sleep?: (ms: number) => Promise<void>
}

export type PageFetcher = {
  get(url: string): Promise<string>
  post(url: string, form: Record<string, string>): Promise<string>
  /**
   * Moves a page that turned out to be wrong (an error page served as a 200, another course or track) out of the cache,
   * into its `rejected/` directory, so the next request asks the site for it again. Returns where it went, or null when
   * the page wasn't cached (no cache, or rejected already). Moved, not deleted: if the parser was wrong rather than the
   * page, it can go back once the parser is fixed.
   */
  reject(url: string, form?: Record<string, string>): Promise<string | null>
  close(): Promise<void>
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** The fetcher's rules (delay, retries, WAF detection, cache) over any transport. */
export function createFetcher(transport: Transport, options: FetcherOptions = {}): PageFetcher {
  const { delayMs = CRAWL_DELAY_MS, timeoutMs = 30_000, attempts = 4, cacheDir, cacheOnly, log = () => {} } = options
  if (cacheOnly && !cacheDir) throw new Error("A cache-only fetcher needs a cache directory")
  const sleep = options.sleep ?? realSleep
  let lastRequestEnd = Number.NEGATIVE_INFINITY
  // One request at a time, even if callers don't wait for each other.
  let queue: Promise<unknown> = Promise.resolve()

  async function send(request: PageRequest, extraWait = 0) {
    await sleep(Math.max(0, lastRequestEnd + delayMs - Date.now()) + extraWait)
    try {
      return await transport.request(request, timeoutMs)
    } finally {
      lastRequestEnd = Date.now()
    }
  }

  async function load(request: PageRequest): Promise<string> {
    options.onRequest?.(request)
    // Per page, not per run: the WAF's token expires (after 5 minutes by default), sooner than a whole crawl takes, so a
    // later page may need the challenge passed again. Only a challenge right after passing it for this page stops.
    let solved = false
    for (let attempt = 1; ; attempt++) {
      const response = await send(request, attempt > 1 ? delayMs * (attempt - 1) ** 2 : 0).catch((error: Error) => {
        if (error instanceof FatalFetchError) throw error
        if (attempt >= attempts) throw new Error(`${request.url}: ${error.message}`)
        return null
      })
      if (!response) continue
      const kind = classifyResponse(response)
      if (kind === "page") return response.body
      if (kind === "waf") {
        if (!transport.solveChallenge)
          throw new WafChallengeError(
            `AWS WAF challenge instead of ${request.url} (${describe(response)}). A plain fetch can't pass it: run the ` +
              "script without --plain, so a headless browser solves it."
          )
        if (solved)
          throw new WafChallengeError(
            `AWS WAF challenge instead of ${request.url} (${describe(response)}), again after the headless browser ` +
              "passed it once. The WAF may now ask this network for a CAPTCHA: try later, or from another network."
          )
        log("AWS WAF challenge: passing it in the headless browser")
        await sleep(Math.max(0, lastRequestEnd + delayMs - Date.now()))
        try {
          await transport.solveChallenge(request, 60_000)
        } catch (error) {
          // The browser closing isn't the WAF's doing: keep its own error and advice.
          if (error instanceof FatalFetchError) throw error
          throw new WafChallengeError(
            `AWS WAF challenge instead of ${request.url}, and the headless browser couldn't pass it ` +
              `(${(error as Error).message}). The WAF may ask this network for a CAPTCHA: try later, or from another network.`
          )
        } finally {
          lastRequestEnd = Date.now()
        }
        solved = true
        attempt--
        continue
      }
      if (kind === "retry" && attempt < attempts) continue
      throw new HttpError(`${request.url}: ${describe(response)}`, response.status)
    }
  }

  const cacheFile = (request: PageRequest) =>
    `${createHash("sha256")
      .update(`${request.method} ${request.url} ${new URLSearchParams(request.form).toString()}`)
      .digest("hex")}.html`

  async function cached(request: PageRequest) {
    if (!cacheDir) return load(request)
    const path = join(cacheDir, cacheFile(request))
    const hit = await readFile(path, "utf8").catch(() => null)
    if (hit) return hit
    if (cacheOnly) throw new NotCachedError(`${request.url}: not in the cache`)
    const body = await load(request)
    await mkdir(cacheDir, { recursive: true })
    // Written aside, then renamed: a write that fails halfway must not leave a partial page for the next run to read.
    const partial = `${path}.${process.pid}.tmp`
    try {
      await writeFile(partial, body)
      await rename(partial, path)
    } catch (error) {
      await rm(partial, { force: true })
      throw error
    }
    return body
  }

  async function reject(request: PageRequest) {
    if (!cacheDir) return null
    const name = cacheFile(request)
    const rejected = join(cacheDir, "rejected", name)
    await mkdir(dirname(rejected), { recursive: true })
    return rename(join(cacheDir, name), rejected).then(
      () => rejected,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null
        throw error
      }
    )
  }

  /** One at a time, in order: a page is rejected only after it has been written. */
  function enqueue<T>(run: () => Promise<T>) {
    const result = queue.then(run)
    queue = result.catch(() => {})
    return result
  }

  return {
    get: (url) => enqueue(() => cached({ method: "GET", url })),
    post: (url, form) => enqueue(() => cached({ method: "POST", url, form })),
    reject: (url, form) => enqueue(() => reject(form ? { method: "POST", url, form } : { method: "GET", url })),
    close: () => transport.close(),
  }
}

const headersOf = (headers: Headers) => Object.fromEntries(headers.entries())

/** A plain fetch: fails on the challenge, kept to check whether the WAF is still there. */
export function fetchTransport(userAgent = USER_AGENT): Transport {
  return {
    async request({ method, url, form }, timeoutMs) {
      const response = await fetch(url, {
        method,
        body: form ? new URLSearchParams(form) : undefined,
        headers: { "User-Agent": userAgent },
        signal: AbortSignal.timeout(timeoutMs),
      })
      return { status: response.status, headers: headersOf(response.headers), body: await response.text() }
    },
    close: async () => {},
  }
}

/** A headless Chromium, with one context for the whole run so the WAF's cookie is reused. */
export async function browserTransport(userAgent = USER_AGENT): Promise<Transport> {
  const { chromium } = await import("playwright").catch((error: Error) => {
    throw new Error(`Playwright isn't installed (${error.message}): run bun install`)
  })
  // Playwright closes the browser on SIGTERM and SIGHUP but, under Bun, leaves the script running: close it and exit.
  // (Ctrl-C, SIGINT, already works.)
  const browser = await chromium.launch({ handleSIGTERM: false, handleSIGHUP: false }).catch((error: Error) => {
    throw new Error(`Couldn't start the headless Chromium: run bunx playwright install chromium\n${error.message}`)
  })
  const signals = { SIGTERM: 143, SIGHUP: 129 } as const
  const onSignal = (signal: keyof typeof signals) => {
    browser.close().finally(() => process.exit(signals[signal]))
  }
  for (const signal of Object.keys(signals) as (keyof typeof signals)[]) process.once(signal, onSignal)
  const context = await browser.newContext({ userAgent, locale: "it-IT" })
  const closed = (url: string, cause: string) =>
    new BrowserClosedError(`The headless browser closed before ${url} (${cause}): run the script again`)
  /** Turns "Target page, context or browser has been closed" into a {@link BrowserClosedError}: no other try would get through. */
  async function whileOpen<T>(url: string, run: () => Promise<T>): Promise<T> {
    if (!browser.isConnected()) throw closed(url, "it was already closed")
    try {
      return await run()
    } catch (error) {
      const message = (error as Error).message
      if (!browser.isConnected() || /has been closed/.test(message)) throw closed(url, message)
      throw error
    }
  }
  return {
    request: ({ method, url, form }, timeoutMs) =>
      whileOpen(url, async () => {
        const response = await context.request.fetch(url, { method, form, timeout: timeoutMs, failOnStatusCode: false })
        try {
          return { status: response.status(), headers: response.headers(), body: await response.text() }
        } finally {
          // The context keeps every body until it closes, and it stays open for the whole run (for the WAF's cookie).
          await response.dispose()
        }
      }),
    solveChallenge: ({ url }, timeoutMs) =>
      whileOpen(url, async () => {
        const page = await context.newPage()
        try {
          // Only the document and the challenge's own scripts: the site's images, styles and fonts aren't needed.
          await page.route("**/*", (route) =>
            ["image", "stylesheet", "font", "media"].includes(route.request().resourceType())
              ? route.abort()
              : route.continue()
          )
          // The challenge's script reloads the page once it has the token.
          const passed = page.waitForResponse(
            (response) =>
              response.request().isNavigationRequest() &&
              response.frame() === page.mainFrame() &&
              response.status() !== 202 &&
              !wafAction(response.headers()),
            { timeout: timeoutMs }
          )
          passed.catch(() => {})
          await page.goto(url, { timeout: timeoutMs })
          await passed
        } finally {
          // Once the browser is gone this throws too: keep the error that says why the challenge failed.
          await page.close().catch(() => {})
        }
      }),
    async close() {
      for (const signal of Object.keys(signals)) process.off(signal, onSignal)
      await browser.close()
    },
  }
}

/** The headless browser by default; `plain: true` for a plain fetch. A cache-only fetcher never starts the browser. */
export async function openFetcher(options: FetcherOptions & { plain?: boolean; userAgent?: string } = {}) {
  const transport =
    options.plain || options.cacheOnly ? fetchTransport(options.userAgent) : await browserTransport(options.userAgent)
  return createFetcher(transport, options)
}
