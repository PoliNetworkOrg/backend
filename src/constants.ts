export const TRPC_PATH = "/api/trpc"
export const WS_PATH = "/ws"
/** The socket.io namespace of the dashboard's live updates; the bot uses the default one. */
export const DASHBOARD_NAMESPACE = "/dashboard"

export const MESSAGES_RETENTION_DAYS = 7
/**
 * A Telegram user's stored profile (`tg_users`) is deleted this many days after the bot last saw them, unless a moderation
 * record or a grant still needs it; see `cleanTelegramUsers`. The privacy policy should state it.
 */
export const TG_USERS_RETENTION_DAYS = 365
/** Temporary moderation measures are deleted this many months after they end (privacy policy, data retention). */
export const MODERATION_RETENTION_MONTHS = 24
/** How long revocations of permanent measures stay in the moderation audit log; see `endedMeasures`. */
export const ENDED_MODERATION_RETENTION_DAYS = 1
/**
 * What the bot's moderation cards say (`tg_moderation_items.content`: names, the message, the review) is cleared this
 * many days after the card is decided or expires, like the messages themselves. The rest of the row stays
 * {@link MODERATION_RETENTION_MONTHS} months.
 */
export const MODERATION_ITEM_CONTENT_RETENTION_DAYS = 7
/**
 * Events in the backend audit log (`common_audit_events`) are deleted this many months after they were written. It
 * matches the moderation records' retention; the privacy policy should state it.
 */
export const AUDIT_EVENTS_RETENTION_MONTHS = 24
/**
 * How a requester proves a project is theirs (an address or a number, `web_project_requests.verification`) is cleared
 * this many days after the IT Lead approves or rejects the request; a withdrawn or closed one loses it at once.
 */
export const PROJECT_VERIFICATION_RETENTION_DAYS = 30
/**
 * The regulations editor stores a PDF for every text a draft compiles. Compiles nobody used for this many days go,
 * with their PDFs, unless they are a draft's current or last good one.
 */
export const REGULATIONS_COMPILE_RETENTION_DAYS = 30

/** How long an image that its blog post no longer shows is kept, so that removing it can be undone; see `cleanPostImages`. */
export const POST_IMAGES_RETENTION_DAYS = 7
/** How long a link to a blog post's draft works. The nightly job deletes it afterwards; see `cleanPostPreviewLinks`. */
export const POST_PREVIEW_LINK_DAYS = 7
