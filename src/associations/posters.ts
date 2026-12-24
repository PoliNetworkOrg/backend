import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { uploadBlob } from "@/azure/blob"
import { normalizeImage } from "./router"

// Posters of events and promotions: the same limits, and one upload quota.

export const MAX_POSTER_BYTES = 5 * 1024 * 1024
const POSTER = {
  bytes: MAX_POSTER_BYTES,
  pixels: 16_777_216,
  message: "Choose a valid PNG or JPEG poster up to 5 MiB and 16 megapixels",
}
export const posterFile = z.file().min(1).max(MAX_POSTER_BYTES).mime(["image/png", "image/jpeg"])

/** Re-encodes and stores a poster, counted in the account's upload quota; the caller checks who may upload it. */
export async function savePoster(file: File, sub: string, reserveUpload: (sub: string) => Promise<boolean>) {
  if (!(await reserveUpload(sub)))
    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many uploads. Try later." })
  const image = await normalizeImage(Buffer.from(await file.arrayBuffer()), file.type, POSTER)
  return { url: (await uploadBlob(image.bytes, image.extension, file.type)).url }
}
