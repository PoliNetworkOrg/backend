import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  BrowserClosedError,
  classifyResponse,
  createFetcher,
  FatalFetchError,
  HttpError,
  NotCachedError,
  type PageRequest,
  type PageResponse,
  type Transport,
  WafChallengeError,
} from "../scripts/polimi-courses/fetcher"

const COURSE_URL =
  "https://onlineservices.polimi.it/manifesti/manifesti/controller/MostraIndirizziPublic.do?k_corso_la=358"
const PAGE = "<html><body>Informazioni generali</body></html>"

/** What the site answers a plain GET behind the WAF. */
const challenge: PageResponse = {
  status: 202,
  headers: { "x-amzn-waf-action": "challenge", "content-length": "0" },
  body: "",
}
const page: PageResponse = { status: 200, headers: { "content-type": "text/html" }, body: PAGE }
const status = (code: number, body = ""): PageResponse => ({ status: code, headers: {}, body })

/** Answers each request with the next response in line, and records what it was asked. */
function fakeTransport(responses: (PageResponse | Error)[], options: { solve?: () => void } = {}) {
  const requests: PageRequest[] = []
  const solved: PageRequest[] = []
  const transport: Transport = {
    request: vi.fn(async (request: PageRequest) => {
      requests.push(request)
      const next = responses.shift()
      if (!next) throw new Error("no more responses")
      if (next instanceof Error) throw next
      return next
    }),
    close: vi.fn(async () => {}),
  }
  if (options.solve) {
    const solve = options.solve
    transport.solveChallenge = vi.fn(async (request: PageRequest) => {
      solved.push(request)
      solve()
    })
  }
  return { transport, requests, solved }
}

const noWait = { delayMs: 0, sleep: async () => {} }

describe("Polimi page fetcher", () => {
  describe("classifyResponse", () => {
    it("reads AWS WAF's challenge as the WAF, not as an empty page", () => {
      expect(classifyResponse(challenge)).toBe("waf")
      // Without the header, a 202 with an empty body is still the challenge.
      expect(classifyResponse(status(202))).toBe("waf")
      expect(classifyResponse(status(202, "  \n"))).toBe("waf")
      // The site's pages never answer 202, so one with a body (the challenge's own page) is the WAF too.
      expect(classifyResponse(status(202, PAGE))).toBe("waf")
    })

    it("reads any x-amzn-waf-action as the WAF, whatever the status and the header's case", () => {
      expect(classifyResponse({ status: 405, headers: { "X-Amzn-Waf-Action": "captcha" }, body: "<html>" })).toBe("waf")
      expect(classifyResponse({ status: 403, headers: { "x-amzn-waf-action": "block" }, body: "" })).toBe("waf")
    })

    it("only takes a 200 with a body as a page", () => {
      expect(classifyResponse(page)).toBe("page")
      expect(classifyResponse(status(200))).toBe("error")
      expect(classifyResponse(status(200, " \n "))).toBe("error")
      expect(classifyResponse(status(204))).toBe("error")
      expect(classifyResponse(status(302))).toBe("error")
      expect(classifyResponse(status(404, PAGE))).toBe("error")
    })

    it("retries the site's occasional 5xx", () => {
      expect(classifyResponse(status(500, "Internal Server Error"))).toBe("retry")
      expect(classifyResponse(status(503))).toBe("retry")
    })
  })

  describe("createFetcher", () => {
    it("fails a challenge it can't pass with an error that names the WAF", async () => {
      const { transport, requests } = fakeTransport([challenge])
      const fetcher = createFetcher(transport, noWait)
      const error = await fetcher.get(COURSE_URL).catch((e: Error) => e)
      expect(error).toBeInstanceOf(WafChallengeError)
      expect((error as Error).message).toMatch(/AWS WAF challenge/)
      expect((error as Error).message).toContain("HTTP 202, x-amzn-waf-action: challenge, empty body")
      expect((error as Error).message).toContain("--plain")
      // Not retried as if the site had failed.
      expect(requests).toHaveLength(1)
    })

    it("passes the challenge in the browser once, then asks again", async () => {
      let passed = false
      const { transport, requests, solved } = fakeTransport([challenge, page, page], {
        solve: () => {
          passed = true
        },
      })
      const fetcher = createFetcher(transport, noWait)
      await expect(fetcher.get(COURSE_URL)).resolves.toBe(PAGE)
      expect(passed).toBe(true)
      expect(solved).toEqual([{ method: "GET", url: COURSE_URL }])
      expect(requests).toHaveLength(2)
      // The next page reuses the browser's cookie: no second challenge.
      await expect(fetcher.get(`${COURSE_URL}1`)).resolves.toBe(PAGE)
      expect(solved).toHaveLength(1)
    })

    it("gives up when the challenge comes back after the browser passed it", async () => {
      const { transport, solved } = fakeTransport([challenge, challenge], { solve: () => {} })
      const error = await createFetcher(transport, noWait)
        .get(COURSE_URL)
        .catch((e: Error) => e)
      expect(error).toBeInstanceOf(WafChallengeError)
      expect((error as Error).message).toMatch(/AWS WAF challenge .* again after the headless browser passed it/)
      expect(solved).toHaveLength(1)
    })

    it("names the WAF when the browser can't pass the challenge", async () => {
      const { transport } = fakeTransport([challenge], {
        solve: () => {
          throw new Error("Timeout 60000ms exceeded")
        },
      })
      const error = await createFetcher(transport, noWait)
        .get(COURSE_URL)
        .catch((e: Error) => e)
      expect(error).toBeInstanceOf(WafChallengeError)
      expect((error as Error).message).toMatch(/AWS WAF challenge .* couldn't pass it \(Timeout 60000ms exceeded\)/)
    })

    it("keeps the browser's closing apart from the WAF when it happens during the challenge", async () => {
      const closed = new BrowserClosedError("The headless browser closed before the page")
      const { transport } = fakeTransport([challenge], {
        solve: () => {
          throw closed
        },
      })
      const error = await createFetcher(transport, noWait)
        .get(COURSE_URL)
        .catch((e: Error) => e)
      expect(error).toBe(closed)
      expect(error).not.toBeInstanceOf(WafChallengeError)
    })

    it("fails a 200 without a body instead of returning an empty page", async () => {
      const { transport } = fakeTransport([status(200)])
      const error = await createFetcher(transport, noWait)
        .get(COURSE_URL)
        .catch((e: Error) => e)
      expect(error).toBeInstanceOf(HttpError)
      expect(error).not.toBeInstanceOf(WafChallengeError)
      expect((error as Error).message).toBe(`${COURSE_URL}: HTTP 200, empty body`)
    })

    it("tries a 5xx or a network error again, then gives up", async () => {
      const retried = fakeTransport([status(500), new Error("ECONNRESET"), page])
      await expect(createFetcher(retried.transport, noWait).get(COURSE_URL)).resolves.toBe(PAGE)
      expect(retried.requests).toHaveLength(3)

      const failing = fakeTransport([status(500), status(502), status(503), status(500, "oops")])
      const error = await createFetcher(failing.transport, noWait)
        .get(COURSE_URL)
        .catch((e: Error) => e)
      expect((error as HttpError).status).toBe(500)
      expect(failing.requests).toHaveLength(4)
    })

    it("doesn't retry once the browser is closed, and fails so the run stops", async () => {
      const closed = new BrowserClosedError("The headless browser closed before the page")
      const { transport, requests } = fakeTransport([closed, page])
      const error = await createFetcher(transport, noWait)
        .get(COURSE_URL)
        .catch((e: Error) => e)
      expect(error).toBe(closed)
      expect(error).toBeInstanceOf(FatalFetchError)
      expect(requests).toHaveLength(1)
    })

    it("doesn't retry a 4xx", async () => {
      const { transport, requests } = fakeTransport([status(404, "Not found")])
      await expect(createFetcher(transport, noWait).get(COURSE_URL)).rejects.toThrow(
        `${COURSE_URL}: HTTP 404, 9-character body`
      )
      expect(requests).toHaveLength(1)
    })

    it("waits the crawl delay between requests, and longer before each retry", async () => {
      const waits: number[] = []
      vi.useFakeTimers({ now: 0, toFake: ["Date"] })
      try {
        const { transport } = fakeTransport([page, status(500), page])
        const fetcher = createFetcher(transport, {
          delayMs: 5_000,
          sleep: async (ms) => {
            waits.push(ms)
          },
        })
        await fetcher.get(COURSE_URL)
        await fetcher.get(`${COURSE_URL}1`)
      } finally {
        vi.useRealTimers()
      }
      // The clock doesn't move: the first request goes at once, the next wait the whole delay, a retry more.
      expect(waits).toEqual([0, 5_000, 10_000])
    })

    it("sends one request at a time, even when callers don't wait", async () => {
      let inFlight = 0
      let most = 0
      const transport: Transport = {
        request: async () => {
          most = Math.max(most, ++inFlight)
          await new Promise((resolve) => setTimeout(resolve, 5))
          inFlight--
          return page
        },
        close: async () => {},
      }
      const fetcher = createFetcher(transport, noWait)
      await Promise.all([fetcher.get(COURSE_URL), fetcher.get(COURSE_URL), fetcher.post(COURSE_URL, { k_cf: "222" })])
      expect(most).toBe(1)
    })

    describe("cache", () => {
      let dir: string | undefined
      afterEach(async () => {
        if (dir) await rm(dir, { recursive: true, force: true })
      })

      it("reads a page it kept instead of asking again, and keeps only pages", async () => {
        dir = await mkdtemp(join(tmpdir(), "polimi-fetcher-"))
        const { transport, requests } = fakeTransport([page, page, challenge, page])
        const fetcher = createFetcher(transport, { ...noWait, cacheDir: dir })
        await expect(fetcher.get(COURSE_URL)).resolves.toBe(PAGE)
        await expect(fetcher.get(COURSE_URL)).resolves.toBe(PAGE)
        expect(requests).toHaveLength(1)
        // A POST's form is part of what's kept.
        await fetcher.post(COURSE_URL, { k_cf: "222" })
        expect(requests).toHaveLength(2)
        await expect(fetcher.post(COURSE_URL, { k_cf: "19" })).rejects.toBeInstanceOf(WafChallengeError)
        expect(await readdir(dir)).toHaveLength(2)
      })

      it("reads only the cache when told to, and never asks the site", async () => {
        dir = await mkdtemp(join(tmpdir(), "polimi-fetcher-"))
        await createFetcher(fakeTransport([page]).transport, { ...noWait, cacheDir: dir }).get(COURSE_URL)
        const { transport, requests } = fakeTransport([page])
        const fetcher = createFetcher(transport, { ...noWait, cacheDir: dir, cacheOnly: true })
        await expect(fetcher.get(COURSE_URL)).resolves.toBe(PAGE)
        await expect(fetcher.get(`${COURSE_URL}0`)).rejects.toBeInstanceOf(NotCachedError)
        expect(requests).toEqual([])
        expect(() => createFetcher(transport, { cacheOnly: true })).toThrow(/cache directory/)
      })

      it("tells each page asked of the site once, retries included, and not the cached ones", async () => {
        dir = await mkdtemp(join(tmpdir(), "polimi-fetcher-"))
        const asked: string[] = []
        const { transport } = fakeTransport([status(500), page])
        const fetcher = createFetcher(transport, { ...noWait, cacheDir: dir, onRequest: (r) => asked.push(r.url) })
        await fetcher.get(COURSE_URL)
        await fetcher.get(COURSE_URL)
        expect(asked).toEqual([COURSE_URL])
      })

      it("moves a page that turned out wrong out of the cache, so the next request asks for it again", async () => {
        dir = await mkdtemp(join(tmpdir(), "polimi-fetcher-"))
        const wrong: PageResponse = { ...page, body: "<html><body>Servizio non disponibile</body></html>" }
        const { transport, requests } = fakeTransport([wrong, page, page])
        const fetcher = createFetcher(transport, { ...noWait, cacheDir: dir })
        await expect(fetcher.get(COURSE_URL)).resolves.toBe(wrong.body)
        await fetcher.post(COURSE_URL, { k_cf: "19" })
        const moved = await fetcher.reject(COURSE_URL)
        expect(moved).toMatch(/[/\\]rejected[/\\][0-9a-f]{64}\.html$/)
        // Kept aside, to look at or to move back.
        expect(await readFile(moved as string, "utf8")).toBe(wrong.body)
        expect(await fetcher.reject(COURSE_URL)).toBeNull()
        await expect(fetcher.get(COURSE_URL)).resolves.toBe(PAGE)
        expect(requests.map((r) => r.method)).toEqual(["GET", "POST", "GET"])
        // A POST is told apart by its form.
        expect(await fetcher.reject(COURSE_URL, { k_cf: "222" })).toBeNull()
        expect(await fetcher.reject(COURSE_URL, { k_cf: "19" })).not.toBeNull()
        // Without a cache there's nothing to move.
        expect(await createFetcher(fakeTransport([]).transport, noWait).reject(COURSE_URL)).toBeNull()
      })
    })
  })
})
