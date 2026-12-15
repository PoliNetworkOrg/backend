import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, join, normalize, relative } from "node:path"

/** GitHub's heading anchor: lower case, punctuation dropped, spaces to hyphens. */
export function slug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-")
}

/** Markdown without fenced code blocks and inline code, where links are not links. */
function prose(source: string): string {
  return source.replace(/^(```|~~~)[\s\S]*?^\1/gm, "").replace(/`[^`\n]*`/g, "")
}

export function anchors(source: string): Set<string> {
  const seen = new Map<string, number>()
  const out = new Set<string>()
  for (const match of prose(source).matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const base = slug(match[1] as string)
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    out.add(count ? `${base}-${count}` : base)
  }
  return out
}

export type BrokenLink = { file: string; target: string; why: string }

/** Relative links and anchors in one Markdown file that do not resolve in the repository. */
export function brokenLinks(root: string, file: string): BrokenLink[] {
  const source = readFileSync(join(root, file), "utf8")
  const broken: BrokenLink[] = []
  for (const match of prose(source).matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    const target = match[1] as string
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue
    const [path, anchor] = target.split("#", 2) as [string, string | undefined]
    const resolved = path ? normalize(join(dirname(file), decodeURI(path))) : file
    if (resolved.startsWith("..") || !existsSync(join(root, resolved))) {
      broken.push({ file, target, why: `${relative(".", resolved)} does not exist` })
      continue
    }
    if (anchor && resolved.endsWith(".md") && statSync(join(root, resolved)).isFile()) {
      if (!anchors(readFileSync(join(root, resolved), "utf8")).has(anchor.toLowerCase()))
        broken.push({ file, target, why: `no heading #${anchor} in ${resolved}` })
    }
  }
  return broken
}

export function wordCount(source: string): number {
  return source.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length
}
