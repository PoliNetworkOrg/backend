/**
 * Whether a URL names an image uploaded through the portal: a file `uploadBlob` wrote to this storage container, after
 * `normalizeImage` checked and re-encoded it. Logos and posters must be one, so that an image approved by PoliNetwork
 * cannot be swapped afterwards by whoever controls an outside URL.
 */
export function uploadedImages(account: string, container: string) {
  const prefix = `https://${account}.blob.core.windows.net/${container}/`
  return (url: string) => url.startsWith(prefix) && /^[0-9A-Za-z]{21}\.(png|jpg)$/.test(url.slice(prefix.length))
}
