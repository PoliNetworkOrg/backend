import { logger } from "@/logger"
import { MAX_POST_IMAGE_PIXELS, MAX_POST_IMAGE_SIDE, MAX_POST_PROGRESSIVE_IMAGE_PIXELS } from "./contract"

/** A file to store. */
export type ImageFile = { bytes: Buffer; extension: "webp" | "jpg"; mime: "image/webp" | "image/jpeg" }
export type PreparedImage = {
  width: number
  height: number
  copies: (ImageFile & { width: number; height: number })[]
  linkPreview: ImageFile
}

/** How wide the copies are: a phone, a large phone or a tablet, a computer. */
const COPY_WIDTHS = [640, 1280, 1920]
/** The tallest a WebP can be, and how many pixels one is worth encoding in memory: a longer screenshot gets narrower copies. */
const MAX_WEBP_HEIGHT = 16_383
const MAX_COPY_PIXELS = 12_000_000
/** What the sites that show link previews ask for. They don't all read WebP. */
const LINK_PREVIEW = { width: 1200, height: 630 }

const SIGNATURES = {
  png: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  jpeg: Buffer.from([0xff, 0xd8, 0xff]),
} as const

/** The last image being prepared by this process. */
let turn: Promise<unknown> = Promise.resolve()
/**
 * One image at a time: with the rest of the server the largest took up to 825 MiB, and the pod has 1 GiB. Measure a
 * change here in the Alpine image, with its memory limit: elsewhere sharp's memory behaves differently.
 */
export function prepareImage(bytes: Buffer, mime: string) {
  const prepared = turn.then(() => prepare(bytes, mime))
  turn = prepared.catch(() => {})
  return prepared
}

/**
 * The copies to store of an uploaded image, null when it isn't a readable PNG or JPEG of the type it says. They have only
 * its pixels, turned the way up its metadata says: none of the metadata, such as where a photo was taken. None is larger
 * than the image, apart from the link preview, whose size is fixed.
 *
 * Unlike `normalizeImage`, for logos and posters, it doesn't mind bytes after the image, which some phones add to their
 * photos: nothing of the file is stored as it is.
 */
async function prepare(bytes: Buffer, mime: string): Promise<PreparedImage | null> {
  const kind = mime === "image/png" ? "png" : mime === "image/jpeg" ? "jpeg" : null
  // Before the decoder, which reads many more formats, SVG among them.
  if (!kind || !bytes.subarray(0, SIGNATURES[kind].length).equals(SIGNATURES[kind])) return null
  try {
    const { default: sharp } = await import("sharp")
    // The decoded images it would keep, and the lines each thread works on, are most of the memory, and save no time here.
    sharp.cache(false)
    sharp.concurrency(1)
    const image = sharp(bytes, { limitInputPixels: MAX_POST_IMAGE_PIXELS, failOn: "warning" })
    const { format, autoOrient, isProgressive } = await image.metadata()
    const { width: fullWidth, height: fullHeight } = autoOrient
    if (format !== kind || Math.max(fullWidth, fullHeight) > MAX_POST_IMAGE_SIDE) return null
    if (isProgressive && fullWidth * fullHeight > MAX_POST_PROGRESSIVE_IMAGE_PIXELS) return null
    image.autoOrient()

    // One at a time too, for the same memory.
    const copies: PreparedImage["copies"] = []
    const widest = Math.min(fullWidth, Math.floor(Math.sqrt((MAX_COPY_PIXELS * fullWidth) / fullHeight)))
    for (const width of new Set(COPY_WIDTHS.map((width) => Math.min(width, widest)))) {
      const { data, info } = await image
        .clone()
        .resize({ width, height: MAX_WEBP_HEIGHT, fit: "inside" })
        .webp()
        .toBuffer({ resolveWithObject: true })
      if (copies.at(-1)?.width === info.width) continue
      copies.push({ bytes: data, extension: "webp", mime: "image/webp", width: info.width, height: info.height })
    }
    const preview = await image
      .clone()
      .resize({ ...LINK_PREVIEW, fit: "cover" })
      .flatten({ background: "#ffffff" })
      .jpeg()
      .toBuffer()
    return {
      width: fullWidth,
      height: fullHeight,
      copies,
      linkPreview: { bytes: preview, extension: "jpg", mime: "image/jpeg" },
    }
  } catch (err) {
    // It starts like an image, but its pixels can't be read, or are too many. Logged, in case it isn't the file's fault.
    logger.warn({ err, bytes: bytes.length, mime }, "[posts] could not read an uploaded image")
    return null
  }
}
