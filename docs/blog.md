# What a blog post can contain

The dashboard's preview and the website both render a post's body from this page. The backend checks it when a draft is
saved ([`src/posts/markdown.ts`](../src/posts/markdown.ts)) and refuses what isn't here.

A body is [CommonMark](https://commonmark.org) with the [GFM extensions](https://github.github.com/gfm/), read with
`mdast-util-from-markdown` and `mdast-util-gfm`. `remark-parse` with `remark-gfm` (so `react-markdown` too) reads it in
the same way: use them, with their default options. The title and the summary are plain text, not Markdown.

## Supported

| What | How | Notes |
| --- | --- | --- |
| Headings | `## Heading` to `###### Heading` | From level 2: the title is the page's level 1 |
| Bold, italic, struck | `**a**`, `_a_`, `~~a~~` | |
| Links | `[text](https://…)`, `[text][name]`, `<https://…>`, `https://…` | See [addresses](#addresses) |
| Lists | `- a`, `1. a`, `- [x] a` | Nested too |
| Quotes | `> a` | |
| Code | `` `a` ``, or a block between ` ``` ` lines | HTML inside code is only text |
| Tables | `\| a \| b \|` with a `\| --- \| --- \|` line | One line per row |
| Images | `![alternative text](image:123 "optional caption")` | By the id of an uploaded image |
| Notes | `text[^1]` and `[^1]: the note` | |
| Separators | `---` | |

### Images

`web.posts.images.upload` takes a form with the post's `id` and the `file`, a PNG or JPEG up to 10 MiB and 50 megapixels
(16 for a progressive JPEG or an interlaced PNG, which take much more memory to read), at most 20,000 pixels on a side,
and answers with the image: its `id`, `width` and `height`, and its `copies`. An image belongs to the post it was
uploaded for, and no other post can show it. In a body its address is `image:<id>`: whoever shows the post finds the id
in the `images` that come with it, and picks a copy.

- **`copies`** are WebP, at most 640, 1280 and 1920 pixels wide, the narrowest first. None is wider than the image: the
  last copy of one narrower than 1920 pixels has its own width. No copy is taller than 16,383 pixels or over 12
  megapixels, so those of a very tall image are narrower: read each one's `width` and `height`.
- **`linkPreviewUrl`** is a 1200×630 JPEG cropped around the centre, for the link previews of a post that has it as cover.

The website gets them in the same way: `web.posts.get` and `web.posts.preview` give `images` too, and the cover may be
among them.

An image without alternative text (`![](image:123)`) can be saved, not published. `admin.get` lists the first 20 of each
body in `missingAlts`, and `publish` answers `INCOMPLETE` with an issue `{ field, problem: "missingAlt", line }` for
each.

## Refused

A refused save changes nothing. It answers `INVALID_MARKDOWN` in `error.data.reason`, with one entry for each problem in
`error.data.issues`: `{ field: "bodyIt" | "bodyEn", problem, line }`, up to 20 for each body.

| `problem` | Why |
| --- | --- |
| `RAW_HTML` | HTML outside code, comments included. Write `\<` or use code to show a tag |
| `HEADING_LEVEL` | A level 1 heading, also when it is underlined with `===` |
| `LINK_ADDRESS` | An address other than the ones below |
| `IMAGE_ADDRESS` | An image by anything but `image:<id>`, or by reference (`![a][b]`) |
| `IMAGE_NOT_FOUND` | An id that isn't an image uploaded for this post |
| `TOO_COMPLEX` | More than 5,000 lines, 10 quotes or lists opened on one line, or, without a blank line in between, 10,000 characters or 1,000 formatting marks (`*`, `_`, `~`, backticks, square brackets, `<!`, `<?`, `www.`). The parser would hold up the whole backend |

### Addresses

A link leads to an `http://` or `https://` address, an email address (`mailto:`) or a page of the website, as a path that
starts with one `/` (`/progetti`, `/blog/an-article#a-section`). Everything else is refused, such as `javascript:`,
`//example.org`, a relative path or `#a-section` alone. Renderers must allow only these too.
