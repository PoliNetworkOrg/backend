import { describe, expect, it, vi } from "vitest"

/** The two clients that these settings give, and the warnings. */
async function load(settings: Record<string, string>) {
  const saved = { ...process.env }
  const warn = vi.fn()
  try {
    for (const name of Object.keys(process.env)) if (name.startsWith("POLINETCC_")) delete process.env[name]
    Object.assign(process.env, {
      NODE_ENV: "production",
      LOG_LEVEL: "silent",
      ENCRYPTION_KEY: "0123456789abcdef".repeat(4),
      DB_HOST: "localhost",
      DB_USER: "postgres",
      DB_PASS: "postgres",
      DB_NAME: "test",
      ...settings,
    })
    vi.resetModules()
    vi.doMock("@/logger", () => ({ logger: { warn } }))
    const { polinetcc, blogPolinetcc } = await import("@/polinetcc")
    return { polinetcc, blogPolinetcc, warn }
  } finally {
    process.env = saved
    vi.doUnmock("@/logger")
    vi.resetModules()
  }
}

const API = { POLINETCC_API_URL: "http://shortener.test:6111/api", POLINETCC_API_TOKEN: "pns_groups" }

describe("the blog's shortener", () => {
  const BLOG = { POLINETCC_API_URL: API.POLINETCC_API_URL, POLINETCC_BLOG_TOKEN: "pns_blog" }

  it("is on with its own token, in its own namespace, whether or not the groups' links are", async () => {
    const { polinetcc, blogPolinetcc } = await load({ ...API, ...BLOG })
    expect(blogPolinetcc?.joinUrl("K7MX3")).toBe("https://polinet.cc/b/K7MX3")
    expect(polinetcc?.joinUrl("K7MX3P")).toBe("https://polinet.cc/g/K7MX3P")
    const alone = await load({ ...BLOG, POLINETCC_BLOG_NAMESPACE: "blog" })
    expect(alone.blogPolinetcc?.joinUrl("K7MX3")).toBe("https://polinet.cc/blog/K7MX3")
    expect(alone.polinetcc).toBeNull()
  })

  it("is off without its token, and says so only when the token is there without the URL", async () => {
    for (const NODE_ENV of ["development", "production"]) {
      const { blogPolinetcc, warn } = await load({ ...API, NODE_ENV })
      expect(blogPolinetcc).toBeNull()
      expect(warn).not.toHaveBeenCalled()
    }
    const { blogPolinetcc, warn } = await load({ POLINETCC_BLOG_TOKEN: "pns_blog" })
    expect(blogPolinetcc).toBeNull()
    expect(warn).toHaveBeenCalledOnce()
    expect(JSON.stringify(warn.mock.calls)).not.toContain("pns_blog")
  })

  it("is in memory in development, apart from the groups'", async () => {
    const { polinetcc, blogPolinetcc } = await load({ NODE_ENV: "development" })
    await blogPolinetcc?.upsert("K7MX3", "https://polinetwork.org/blog/a", [])
    expect(await blogPolinetcc?.list()).toHaveLength(1)
    expect(await polinetcc?.list()).toEqual([])
  })

  it("never shares the groups' namespace, which each nightly run would empty of the other's links", async () => {
    const { polinetcc, blogPolinetcc, warn } = await load({ ...API, ...BLOG, POLINETCC_BLOG_NAMESPACE: "g" })
    expect(polinetcc).not.toBeNull()
    expect(blogPolinetcc).toBeNull()
    expect(warn).toHaveBeenCalledOnce()
  })
})
