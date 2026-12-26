import { type SyncResult, shortCodeValidator, syncNamespaceSchema } from "@polinetwork/polinet.cc"
import { buildJoinUrl, type PolinetccClient, PolinetccError, type ShortLink, type ShortLinkInput } from "./types"

/**
 * The shortener in memory, for tests and local development: it takes and refuses the same input as the real one, and
 * forgets everything at a restart. Its join URLs lead nowhere.
 */
export function createMemoryPolinetcc(
  options: { publicUrl?: string; namespace?: string; links?: ShortLinkInput[] } = {}
): PolinetccClient {
  const address = { publicUrl: options.publicUrl ?? "https://short.example", namespace: options.namespace ?? "g" }
  const links = new Map<string, ShortLink>()

  const apply = (operation: string, entries: ShortLinkInput[], prune: boolean): SyncResult => {
    // Everything is checked before the first write: all or nothing.
    const wanted = parse(operation, entries)
    const result: SyncResult = { created: 0, updated: 0, unchanged: 0, deleted: 0 }
    for (const link of wanted.values()) {
      const existing = links.get(link.code)
      if (!existing) result.created++
      else if (existing.url === link.url && sameTags(existing.tags, link.tags)) result.unchanged++
      else result.updated++
      links.set(link.code, link)
    }
    if (prune) for (const code of links.keys()) if (!wanted.has(code) && links.delete(code)) result.deleted++
    return result
  }

  if (options.links) apply("seed", options.links, false)

  return {
    async upsert(code, url, tags) {
      apply("upsert", [{ code, url, tags }], false)
      return copy(links.get(code.toUpperCase()) as ShortLink)
    },
    async remove(code) {
      if (!shortCodeValidator.safeParse(code).success) throw rejected("remove", "not a valid short code")
      links.delete(code.toUpperCase())
    },
    async sync(entries, { prune }) {
      return apply("sync", entries, prune)
    },
    async list() {
      return [...links.values()].sort((a, b) => (a.code < b.code ? -1 : 1)).map(copy)
    },
    joinUrl: (code) => buildJoinUrl(address, code),
  }
}

function parse(operation: string, entries: ShortLinkInput[]): Map<string, ShortLink> {
  const input = syncNamespaceSchema.safeParse({
    urls: entries.map(({ code, url, tags }) => ({ shortCode: code, url, tags })),
  })
  if (!input.success) throw rejected(operation, input.error.issues[0]?.message ?? "invalid request")
  const wanted = new Map<string, ShortLink>()
  for (const { shortCode, url, tags } of input.data.urls) {
    const code = shortCode.toUpperCase()
    if (wanted.has(code)) throw rejected(operation, `Codes listed more than once: ${code}`)
    wanted.set(code, { code, url, tags: [...new Set(tags)].sort() })
  }
  return wanted
}

function rejected(operation: string, detail: string): PolinetccError {
  return new PolinetccError("rejected", { operation, status: 400, attempts: 1, detail })
}

function sameTags(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((tag, i) => tag === b[i])
}

function copy(link: ShortLink): ShortLink {
  return { ...link, tags: [...link.tags] }
}
