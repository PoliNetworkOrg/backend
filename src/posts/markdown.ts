import type { Nodes } from "mdast"
import { fromMarkdown } from "mdast-util-from-markdown"
import { gfmFromMarkdown } from "mdast-util-gfm"
import { gfm } from "micromark-extension-gfm"
import type { MarkdownProblem } from "./contract"

/** Something in a body that a post can't contain, and the line it is on. */
export type MarkdownIssue = { problem: MarkdownProblem; line: number }
/** An uploaded image a body shows: `![alternative text](image:123)`. */
export type MarkdownImage = { id: number; line: number; hasAlt: boolean }

/** Enough to correct a body by, whatever was pasted into it. */
export const MAX_ISSUES = 20
const site = new URL("https://site.invalid")

/**
 * The parser's time grows with the square of each of these, and it runs on the server's only thread: 50,000 characters
 * of `>- ` took a minute. No article comes near them.
 */
const MAX_LINES = 5_000
/** Quotes and lists opened on one line. */
const MAX_NESTING = 10
/** Emphasis marks, backticks, square brackets, `<!`, `<?` and `www.` between two blank lines. */
const MAX_DELIMITERS = 1_000
/** Characters between two blank lines: after an open bracket, every word is checked against all the text before it. */
const MAX_BLOCK = 10_000

/** The first line of what would take too long to parse, null when nothing does. */
function tooComplex(source: string) {
  let delimiters = 0
  let block = 0
  for (const [index, text] of source.split(/\r\n|\r|\n/).entries()) {
    if (index >= MAX_LINES) return index + 1
    const blank = !text.trim()
    delimiters = blank ? 0 : delimiters + (text.match(/[*_~`[\]]|<[!?]|www\./g)?.length ?? 0)
    block = blank ? 0 : block + text.length
    const containers = /^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)))+/.exec(text)?.[0]
    const nesting = containers?.match(/[>+*-]|\d+/g)?.length ?? 0
    if (delimiters > MAX_DELIMITERS || block > MAX_BLOCK || nesting > MAX_NESTING) return index + 1
  }
  return null
}

/** An http(s) address, an email address or a page of the site (`/progetti/...`), as an acknowledgement's link. */
function isAllowedLink(url: string) {
  if (/^https?:\/\//i.test(url)) return URL.canParse(url)
  if (/^mailto:\S+$/i.test(url)) return true
  // URL parsing removes tabs and line breaks, and reads backslashes as slashes: `/\example.org` is another site.
  return /^\/(?![/\\])/.test(url.replace(/[\t\r\n]/g, "")) && URL.parse(url, site)?.origin === site.origin
}

/** The id in an `image:123` address: a PostgreSQL integer. */
function imageId(url: string) {
  const id = Number(/^image:([1-9]\d{0,9})$/.exec(url)?.[1])
  return id <= 2_147_483_647 ? id : null
}

/** What can be in the middle of a word: any other node starts a new one. */
const INLINE = new Set<Nodes["type"]>(["text", "inlineCode", "emphasis", "strong", "delete", "link", "linkReference"])

/**
 * Reads a body as the dashboard and the website do (CommonMark and GFM, see `docs/blog.md`) and returns what it can't
 * contain, with the images it shows and how many words it has, without the Markdown. Whether the images exist is the
 * caller's to check.
 */
export function readMarkdown(source: string): { issues: MarkdownIssue[]; images: MarkdownImage[]; words: number } {
  const complex = tooComplex(source)
  if (complex !== null) return { issues: [{ problem: "TOO_COMPLEX", line: complex }], images: [], words: 0 }
  const issues: MarkdownIssue[] = []
  const images: MarkdownImage[] = []
  let text = ""
  // A stack rather than recursion: quotes and lists can be nested as deep as the text is long.
  const nodes: Nodes[] = [fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })]
  for (let node = nodes.pop(); node && issues.length < MAX_ISSUES; node = nodes.pop()) {
    const line = node.position?.start.line ?? 1
    if (!INLINE.has(node.type)) text += " "
    if (node.type === "text" || node.type === "inlineCode" || node.type === "code") text += node.value
    if (node.type === "html") issues.push({ problem: "RAW_HTML", line })
    if (node.type === "heading" && node.depth === 1) issues.push({ problem: "HEADING_LEVEL", line })
    if ((node.type === "link" || node.type === "definition") && !isAllowedLink(node.url))
      issues.push({ problem: "LINK_ADDRESS", line })
    // An image by reference would take its address from a definition, which is a link's.
    if (node.type === "imageReference") issues.push({ problem: "IMAGE_ADDRESS", line })
    if (node.type === "image") {
      const id = imageId(node.url)
      if (id === null) issues.push({ problem: "IMAGE_ADDRESS", line })
      else images.push({ id, line, hasAlt: Boolean(node.alt?.trim()) })
    }
    // Reversed, so that they are read in the order of the text.
    if ("children" in node) nodes.push(...node.children.toReversed())
  }
  return { issues, images, words: text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length }
}

/** An adult reads about 200 to 250 words of prose a minute. */
const WORDS_PER_MINUTE = 200
export const readingMinutes = (words: number) => Math.max(1, Math.round(words / WORDS_PER_MINUTE))
