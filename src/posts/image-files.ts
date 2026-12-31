import { deleteBlob, uploadBlob } from "@/azure/blob"
import { logger } from "@/logger"
import type { ImageFile } from "./images"

/** Stores one file of an image in the public container, and returns its address. */
export const storeImageFile = async ({ bytes, extension, mime }: ImageFile) =>
  (await uploadBlob(bytes, extension, mime)).url

/** Deletes files that no row names any more; a failure is logged with the address, not reported. */
export async function removeImageFiles(urls: string[]) {
  const results = await Promise.allSettled(urls.map((url) => deleteBlob(url)))
  for (const [index, result] of results.entries())
    if (result.status === "rejected")
      logger.error({ err: result.reason, file: urls[index] }, "[posts] could not delete an image's file")
}
