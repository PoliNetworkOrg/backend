import { VIEWER_PERMISSIONS } from "@/moderation/contract"
import type { LiveTopic } from "./dashboard"

/** Who is told about each topic: whoever holds one of the permissions that read it, as in the procedures' policies. */
export const TOPIC_PERMISSIONS: Record<LiveTopic, readonly string[]> = {
  "tg.moderation": VIEWER_PERMISSIONS,
  "tg.auditLog": ["tg:audit:read"],
  "tg.groups": ["admin:access"],
  "tg.grants": ["tg:grants:read"],
  "web.reports": ["web:reports:manage"],
}

type Announcer = (topic: LiveTopic) => void

let announcer: Announcer | null = null

/** Registers the running socket server. Returns the function that unregisters it, at shutdown. */
export function registerDashboards(announce: Announcer): () => void {
  announcer = announce
  return () => {
    if (announcer === announce) announcer = null
  }
}

/**
 * Tells the open dashboards that `topic` changed. Call it once the write is committed, or they read the old state.
 * Best effort: nothing happens without a running socket server, and a dashboard reads everything again when it
 * reconnects.
 */
export function announce(topic: LiveTopic): void {
  announcer?.(topic)
}
