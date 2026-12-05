export type DriveItem = {
  id: string
  name: string
  kind: "folder" | "pdf"
  size: number | null
  modifiedAt: string | null
  webUrl: string | null
}

export type DriveListing = {
  folder: { id: string; name: string; parentId: string | null; isRoot: boolean }
  /** Path below the configured root, e.g. "Verbali/2026"; "" at the root. */
  path: string
  /** The folders above this one, from the configured root down to its parent; empty at the root. */
  ancestors: { id: string; name: string }[]
  items: DriveItem[]
}

/** One of the association's document libraries (a OneDrive or SharePoint drive), restricted to one root folder. */
export interface Drive {
  /** Stable key from the configuration, stored with requests and documents; item IDs are only unique per drive. */
  readonly id: string
  /** Shown in the dashboard, e.g. "OneDrive · Segreteria". */
  readonly label: string
  list(folderId?: string): Promise<DriveListing>
  download(itemId: string): Promise<{ item: DriveItem; bytes: Uint8Array }>
  /** Uploads into a folder; an existing name gets a numbered suffix instead of being overwritten. */
  upload(folderId: string, fileName: string, bytes: Uint8Array): Promise<DriveItem>
  /** Creates a folder in a folder below the root; a name already taken there fails with "conflict". */
  createFolder(parentId: string, name: string): Promise<DriveItem>
  /** The folder and its path below the root, or null when it is outside the root or missing. */
  folder(folderId: string): Promise<{ id: string; path: string } | null>
  /**
   * Where a file is now (it keeps its id when moved or renamed): the file and its folder, with the folder's path below
   * the root and its web address. Null when it is missing or no longer inside the root.
   */
  locate(itemId: string): Promise<DriveLocation | null>
  /**
   * Deletes a PDF inside the root: OneDrive and SharePoint move it to the recycle bin, where it can be restored. Never
   * a folder or the root; throws `not_found` when it is already gone.
   */
  delete(itemId: string): Promise<void>
}

export type DriveLocation = {
  item: DriveItem
  folder: { id: string; path: string; webUrl: string | null }
}

export class DriveError extends Error {
  constructor(
    readonly code: "not_found" | "outside_root" | "not_pdf" | "too_large" | "unavailable" | "conflict" | "invalid_name",
    message: string
  ) {
    super(message)
    this.name = "DriveError"
  }
}

/** PDFs larger than this are refused: they would not fit the database or an email comfortably. */
export const MAX_PDF_BYTES = 30 * 1024 * 1024

export function isPdfName(name: string) {
  return name.toLowerCase().endsWith(".pdf")
}

/** Characters OneDrive and SharePoint refuse in a name. */
const INVALID_NAME_CHARACTERS = /["*:<>?/\\|]/
/** Names OneDrive and SharePoint reserve, whatever the case. */
const RESERVED_NAMES = /^(?:con|prn|aux|nul|com\d|lpt\d|\.lock|desktop\.ini)$/i

/** Why OneDrive would refuse this folder name, or null when it takes it. The name is checked as given, not trimmed. */
export function folderNameError(name: string): string | null {
  if (name.trim() === "") return "Name the folder"
  if (name.length > 250) return "The name is longer than 250 characters"
  if (INVALID_NAME_CHARACTERS.test(name)) return "A folder name can't contain \" * : < > ? / \\ |"
  if (name !== name.trim()) return "A folder name can't start or end with a space"
  if (name.endsWith(".")) return "A folder name can't end with a dot"
  if (RESERVED_NAMES.test(name) || name.includes("_vti_")) return "OneDrive reserves this name"
  if (name.startsWith("~$")) return "A folder name can't start with ~$"
  return null
}
