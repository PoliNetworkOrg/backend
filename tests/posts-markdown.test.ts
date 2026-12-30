import { describe, expect, it } from "vitest"
import { readingMinutes, readMarkdown } from "@/posts/markdown"

const problems = (source: string) => readMarkdown(source).issues.map(({ problem, line }) => `${line} ${problem}`)

describe("readMarkdown", () => {
  it("accepts everything docs/blog.md lists", () => {
    const { issues, images } = readMarkdown(`## Heading

### Smaller, with \`code\`

Some **bold**, _italic_ and ~~struck~~ text, a [link](https://polinetwork.org "Title"), a [page](/progetti?x=1#y),
an [address](mailto:info@example.org), <https://example.org>, www.example.org and a note[^1].

- a list
  1. in a list
- [x] a task

> A quote

| Table | Right |
| ----- | ----: |
| 1 < 2 | \`<b>\` |

![A courtyard](image:12 "The courtyard in May")

A [reference][ref].

---

\`\`\`html
<script>shown, not run</script>
\`\`\`

[ref]: https://example.org
[^1]: The note.
`)
    expect(issues).toEqual([])
    expect(images).toEqual([{ id: 12, line: 18, hasAlt: true }])
  })

  it("refuses raw HTML, wherever it is", () => {
    for (const html of ["<script>alert(1)</script>", "a <b>b</b>", "- <br>", "> <!-- x -->", "| a |\n|-|\n| <i> |"])
      expect(new Set(readMarkdown(html).issues.map(({ problem }) => problem)), html).toEqual(new Set(["RAW_HTML"]))
    expect(problems("Uno\n\ndue <img src=x onerror=alert(1)>")).toEqual(["3 RAW_HTML"])
  })

  it("refuses links that don't lead to a site, an email address or a page of ours", () => {
    for (const url of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "&#106;avascript:alert(1)",
      "java\\script:alert(1)",
      "data:text/html,x",
      "vbscript:x",
      "file:///etc/passwd",
      "//example.org",
      "/\\\\example.org",
      "</&#9;/example.org>",
      "pagina",
      "#sezione",
      "https://",
      "image:12",
      "",
    ])
      expect(problems(`[x](${url})`), url).toEqual(["1 LINK_ADDRESS"])
    expect(problems("[x][y]\n\n[y]: javascript:alert(1)")).toEqual(["3 LINK_ADDRESS"])
    expect(problems("<javascript:alert(1)>")).toEqual(["1 LINK_ADDRESS"])
  })

  it("shows only images uploaded here", () => {
    for (const image of ["![x](https://example.org/x.png)", "![x](/x.png)", "![x](image:0)", "![x](image:9999999999)"])
      expect(problems(image), image).toEqual(["1 IMAGE_ADDRESS"])
    expect(problems("![x][y]\n\n[y]: /x.png")).toEqual(["1 IMAGE_ADDRESS"])
    expect(problems("[![x](https://example.org/x.png)](https://example.org)")).toEqual(["1 IMAGE_ADDRESS"])
  })

  it("leaves level 1 to the title", () => {
    expect(problems("# Uno\n\n## Due\n\nTre\n===")).toEqual(["1 HEADING_LEVEL", "5 HEADING_LEVEL"])
  })

  it("stops at what would hold up the server, before parsing it", () => {
    const start = performance.now()
    for (const source of [
      ">".repeat(50_000),
      ">- ".repeat(16_000),
      "*a_ ".repeat(12_000),
      "[".repeat(50_000),
      // One run on each side: the closing one is matched mark by mark.
      `${"*".repeat(25_000)}a${"*".repeat(24_999)}`,
      // HTML that never ends.
      `a ${"<?".repeat(24_999)}`,
      `a ${"<!--".repeat(12_499)}`,
      `a ${"<!A".repeat(16_666)}`,
      "\\``".repeat(16_666),
      "_www.".repeat(10_000),
      `[${"a ".repeat(24_999)}`,
    ])
      expect(problems(source), source.slice(0, 10)).toEqual(["1 TOO_COMPLEX"])
    expect(problems("a\n=\n".repeat(12_000))).toEqual(["5001 TOO_COMPLEX"])
    // Seconds to a minute each when they are parsed.
    expect(performance.now() - start).toBeLessThan(2_000)
    expect(problems("<b>\n\n".repeat(100))).toHaveLength(20)
    // The limits are for what has no blank line in it, not for a long article.
    expect(problems("Una **parola** e un [link](/progetti).\n\n".repeat(1_200))).toEqual([])
  })
})

describe("the reading time", () => {
  it("counts the words someone reads, not the Markdown", () => {
    const words = (source: string) => readMarkdown(source).words
    expect(words("## Two words\n\nThree **mo**re [words](https://example.org/a/b)")).toBe(5)
    expect(words("- one\n- two\n\n> three\n\n---\n\nfour\\\nfive — six")).toBe(6)
    expect(words("| a | b |\n| - | - |\n| c | d |\n\n![not text](image:1)\n\n```sh\nbun run test\n```")).toBe(7)
    expect(words("L’università è `di tutti`")).toBe(4)
    expect(words("")).toBe(0)
  })

  it("is never less than a minute", () => {
    expect([0, 1, 299, 300, 2000].map(readingMinutes)).toEqual([1, 1, 1, 2, 10])
  })
})
