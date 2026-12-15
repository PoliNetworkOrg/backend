/**
 * Matches repository paths against small glob patterns: `**` spans directories, `*` and `?` stay inside one segment.
 * Paths always use `/`, as git prints them.
 */
export function globToRegExp(pattern: string): RegExp {
  let source = ""
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index] as string
    if (char === "*" && pattern[index + 1] === "*") {
      // `**/` matches zero or more directories; a trailing `**` matches the rest of the path.
      const slash = pattern[index + 2] === "/"
      source += slash ? "(?:.*/)?" : ".*"
      index += slash ? 2 : 1
    } else if (char === "*") source += "[^/]*"
    else if (char === "?") source += "[^/]"
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  }
  return new RegExp(`^${source}$`)
}

const cache = new Map<string, RegExp>()

export function matchesGlob(path: string, pattern: string): boolean {
  let regexp = cache.get(pattern)
  if (!regexp) {
    regexp = globToRegExp(pattern)
    cache.set(pattern, regexp)
  }
  return regexp.test(path)
}

export function matchesAny(path: string, patterns: readonly string[]): string | undefined {
  return patterns.find((pattern) => matchesGlob(path, pattern))
}
