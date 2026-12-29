import sharp from "sharp"
import { describe, expect, it, vi } from "vitest"
import { MAX_POST_IMAGE_BYTES, uploadImageSchema } from "@/posts/contract"
import { prepareImage } from "@/posts/images"

const solid = (
  width: number,
  height: number,
  background: string | { r: number; g: number; b: number; alpha: number } = "#1156ae"
) => sharp({ create: { width, height, channels: 4, background } })
const sizes = (image: Awaited<ReturnType<typeof prepareImage>>) =>
  image?.copies.map((copy) => [copy.width, copy.height])
const pixel = async (bytes: Buffer, left: number, top: number) => {
  const { data } = await sharp(bytes)
    .extract({ left, top, width: 1, height: 1 })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  return [...data]
}

vi.mock("@/logger", () => ({ logger: { warn: vi.fn() } }))

describe("The copies of a blog image", () => {
  it.each([
    [
      "wider than every copy",
      2400,
      1200,
      [
        [640, 320],
        [1280, 640],
        [1920, 960],
      ],
    ],
    [
      "between two copies",
      1000,
      500,
      [
        [640, 320],
        [1000, 500],
      ],
    ],
    [
      "exactly as wide as a copy",
      1280,
      640,
      [
        [640, 320],
        [1280, 640],
      ],
    ],
    ["narrower than every copy", 300, 600, [[300, 600]]],
  ])("are never larger than an image %s", async (_, width, height, expected) => {
    const image = await prepareImage(await solid(width, height).png().toBuffer(), "image/png")
    expect([image?.width, image?.height]).toEqual([width, height])
    expect(sizes(image)).toEqual(expected)
    for (const copy of image?.copies ?? []) {
      const { format, width, height } = await sharp(copy.bytes).metadata()
      expect([format, width, height]).toEqual(["webp", copy.width, copy.height])
    }
    const preview = await sharp(image?.linkPreview.bytes).metadata()
    expect([preview.format, preview.width, preview.height]).toEqual(["jpeg", 1200, 630])
  })

  it("keep a photo the right way up, without where it was taken", async () => {
    // Red on the left, blue on the right, to be turned a quarter clockwise: red goes on top.
    const photo = await solid(800, 400, "#0000ff")
      .composite([{ input: await solid(400, 400, "#ff0000").png().toBuffer(), left: 0, top: 0 }])
      .withExif({ IFD0: { Make: "Phone" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "45/1 28/1 40/1" } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer()
    const original = await sharp(photo).metadata()
    expect(original.orientation).toBe(6)
    expect(original.exif?.includes("Phone")).toBe(true)

    const image = await prepareImage(photo, "image/jpeg")
    expect([image?.width, image?.height]).toEqual([400, 800])
    expect(sizes(image)).toEqual([[400, 800]])
    for (const file of [...(image?.copies ?? []), image?.linkPreview]) {
      const { exif, xmp, iptc, icc, orientation } = await sharp(file?.bytes).metadata()
      expect({ exif, xmp, iptc, icc, orientation }).toEqual({})
    }
    const copy = image?.copies[0].bytes as Buffer
    const [top, bottom] = [await pixel(copy, 200, 100), await pixel(copy, 200, 700)]
    expect(top[0]).toBeGreaterThan(200)
    expect(bottom[2]).toBeGreaterThan(200)
  })

  it("put a transparent image on white in the link preview", async () => {
    const image = await prepareImage(
      await solid(700, 350, { r: 0, g: 0, b: 0, alpha: 0 }).png().toBuffer(),
      "image/png"
    )
    expect(await pixel(image?.linkPreview.bytes as Buffer, 600, 300)).toEqual([255, 255, 255])
  })

  it("are narrower for an image taller than a WebP can be", async () => {
    const image = await prepareImage(await solid(1080, 17_000).png().toBuffer(), "image/png")
    expect([image?.width, image?.height]).toEqual([1080, 17_000])
    expect(sizes(image)).toEqual([
      [640, 10_074],
      [1041, 16_383],
    ])
  })

  it("are made for one image at a time, also after one that can't be read", async () => {
    const good = await solid(300, 300).png().toBuffer()
    const done: string[] = []
    const prepare = (name: string, bytes: Buffer) =>
      prepareImage(bytes, "image/png").then((image) => done.push(`${name} ${image ? "ready" : "refused"}`))
    await Promise.all([
      prepare("large", await solid(3000, 3000).png().toBuffer()),
      prepare("broken", good.subarray(0, 60)),
      prepare("small", good),
    ])
    expect(done).toEqual(["large ready", "broken refused", "small ready"])
  })

  it("are made also of a photo with something after it", async () => {
    const photo = Buffer.concat([await solid(700, 350).jpeg().toBuffer(), Buffer.from("a phone's own data")])
    expect(sizes(await prepareImage(photo, "image/jpeg"))).toHaveLength(2)
  })
})

describe("A file that isn't a PNG or a JPEG", () => {
  it("is refused by its content, whatever it says it is", async () => {
    const png = await solid(10, 10).png().toBuffer()
    const jpeg = await solid(10, 10).jpeg().toBuffer()
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>')
    expect(await prepareImage(png, "image/png")).not.toBeNull()
    for (const [bytes, mime] of [
      [png, "image/jpeg"],
      [jpeg, "image/png"],
      [svg, "image/png"],
      [svg, "image/svg+xml"],
      [await solid(10, 10).webp().toBuffer(), "image/png"],
      [jpeg.subarray(0, 200), "image/jpeg"],
      [Buffer.from([0xff, 0xd8, 0xff]), "image/jpeg"],
    ] as const)
      expect(await prepareImage(bytes, mime)).toBeNull()
  })

  it("is refused over 50 megapixels", async () => {
    expect(await prepareImage(await solid(10_000, 5_001).png().toBuffer(), "image/png")).toBeNull()
  })

  it("is refused by its type or over 10 MiB before it is read", () => {
    const id = "00000000-0000-4000-8000-000000000001"
    const accepts = (size: number, type: string) =>
      uploadImageSchema.safeParse({ id, file: new File([new Uint8Array(size)], "a", { type }) }).success
    expect(accepts(MAX_POST_IMAGE_BYTES, "image/jpeg")).toBe(true)
    expect(accepts(MAX_POST_IMAGE_BYTES + 1, "image/jpeg")).toBe(false)
    expect(accepts(0, "image/png")).toBe(false)
    expect(accepts(10, "image/svg+xml")).toBe(false)
  })
})
