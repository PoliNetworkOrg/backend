import { createEnv } from "@t3-oss/env-core"
import { z } from "zod"
import { associationDeliveryModeEnv } from "@/associations/delivery/mode"
import { booleanEnv, DATABASE_ENV } from "@/db/connection-env"
import { DEFAULT_YEAR_SWITCH, parseYearSwitch } from "@/groups/ranking"

const PORT = 3000
const NODE_ENV = z.enum(["development", "production", "test"])
const nodeEnv: z.infer<typeof NODE_ENV> = process.env.NODE_ENV
  ? (process.env.NODE_ENV as z.infer<typeof NODE_ENV>)
  : "development"

// coerce is needed for non-string values, because k8s supports only string env
export const env = createEnv({
  server: {
    // server config
    PORT: z.coerce.number().min(1).max(65535).default(PORT),

    // secrets/encryption
    ENCRYPTION_KEY: z
      .string()
      .regex(/^[A-Fa-f0-9]+$/, "The string must be a valid hex string")
      .min(64)
      .max(1024),

    // main postgres db
    ...DATABASE_ENV,
    /**
     * Whether the API's startup (the database step of src/server.ts) applies pending migrations, as every release
     * before the pre-deploy migration did. Transitional, default true: set it to false once the deployment runs
     * `db/deploy.js` before the API (docs/operations/migrations.md). Either way the API checks the schema before it
     * reports ready.
     */
    DB_MIGRATE_ON_START: booleanEnv(true),

    // main redis
    REDIS_HOST: z.string().min(1).optional(),
    REDIS_PORT: z.coerce.number().min(1).max(65535).default(6379),
    REDIS_USERNAME: z.string().min(1).optional(),
    REDIS_PASSWORD: z.string().min(1).optional(),

    // Azure
    AZURE_TENANT_ID: z.string().min(1).optional(),
    AZURE_CLIENT_ID: z.string().min(1).optional(),
    AZURE_CLIENT_SECRET: z.string().min(1).optional(),
    AZURE_EMAIL_SENDER: z.email().default("noreply@polinetwork.org"),
    LIVE_MAILER_TOKEN: z.string().min(32).optional(),
    LIVE_PUBLIC_URL: z.url().default("https://live.polinetwork.org"),
    AZURE_BLOB_STORAGE_ACCOUNT: z.string().default("polinetworksa"),
    AZURE_BLOB_STORAGE_CONTAINER: z.string().default("file-blobs"),

    // E-signing (CIE). The drives are the OneDrive/SharePoint libraries whose folders the dashboard browses; without
    // Azure credentials in-memory development drives are used. Graph needs Files.ReadWrite.All (or Sites.Selected).
    /** JSON array of `{ id, label, driveId, rootId? }`; `rootId` is the folder the dashboard may use (whole drive). */
    ESIGN_DRIVES: z
      .string()
      .default("[]")
      .transform((value, ctx) => {
        try {
          return JSON.parse(value)
        } catch {
          ctx.addIssue({ code: "custom", message: "ESIGN_DRIVES must be a JSON array" })
          return z.NEVER
        }
      })
      .pipe(
        z
          .array(
            z.object({
              id: z.string().regex(/^[a-z0-9-]{1,40}$/, "lowercase letters, digits and dashes"),
              label: z.string().min(1).max(80),
              driveId: z.string().min(1),
              rootId: z.string().min(1).default("root"),
            })
          )
          .refine((drives) => new Set(drives.map((d) => d.id)).size === drives.length, "Each drive needs its own id")
      ),
    /** Dashboard origin, for links in signature emails. */
    ESIGN_DASHBOARD_URL: z.url().default("https://admin.polinetwork.org"),
    /**
     * How many emails the People outbox sends a minute. Exchange Online accepts about 30 a minute per mailbox, and the
     * Soci outbox sends up to 20 a minute from the same sender: keep the two together in mind when raising it.
     */
    PEOPLE_MAIL_PER_MINUTE: z.coerce.number().int().min(1).max(30).default(20),
    /** The day (MM-DD, UTC) a new academic year starts for group search, which boosts the current cohort's groups. */
    GROUPS_ACADEMIC_YEAR_SWITCH: z
      .string()
      .transform((value, ctx) => {
        try {
          return parseYearSwitch(value)
        } catch {
          ctx.addIssue({ code: "custom", message: "Expected a MM-DD date that occurs every year" })
          return z.NEVER
        }
      })
      .default(DEFAULT_YEAR_SWITCH),
    /**
     * Where group searches read their text from (src/groups/prepared-search.ts). `live` derives it on every request.
     * `compare` still serves that, and also reads the prepared text in the same statement and records only counts of
     * the differences. `prepared` serves `GROUP_SEARCH_PERCENT` % of the eligible searches from the prepared text and
     * compares the others.
     */
    GROUP_SEARCH_MODE: z.enum(["live", "compare", "prepared"]).default("live"),
    /** The share of eligible group searches, 0-100, served from the prepared text in `prepared` mode. */
    GROUP_SEARCH_PERCENT: z.coerce.number().int().min(0).max(100).default(0),
    /** Whether this process rebuilds the prepared search text (src/groups/search-refresh.ts). Serving it is separate. */
    GROUP_SEARCH_REFRESH: z.enum(["on", "off"]).default("off"),
    /** Where soci pay the association fee. Until both are set, no fee year is opened. */
    SOCI_IBAN: z
      .string()
      .transform((value) => value.replace(/\s/g, "").toUpperCase())
      .pipe(z.string().regex(/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/, "an IBAN"))
      .optional(),
    SOCI_BENEFICIARI: z.string().trim().min(1).optional(),
    /** Accept signing certificates not issued by the CIE CAs, e.g. the agent's development key. */
    ESIGN_ALLOW_TEST_CERTIFICATES: z
      .enum(["true", "false"])
      .optional()
      .transform((v) => (v === undefined ? nodeEnv !== "production" : v === "true")),

    /** OCSP for CIE certificates: require (refuse when unknown), prefer (refuse only revoked), off. */
    ESIGN_REVOCATION: z.enum(["require", "prefer", "off"]).default("prefer"),

    // PoliNetwork IdP (RFC v3 §6, §12). Token authentication is enabled when IDP_PUBLIC_URL and
    // OAUTH_BACKEND_RESOURCE_URI are set; snapshot pulls also need the internal resource and the
    // backend client's credentials. Without them every permission check denies.
    IDP_PUBLIC_URL: z.url().optional(),
    /** In-cluster address for requests; identifiers always come from IDP_PUBLIC_URL. */
    IDP_INTERNAL_URL: z.url().optional(),
    OAUTH_BACKEND_RESOURCE_URI: z.url().optional(),
    OAUTH_INTERNAL_RESOURCE_URI: z.url().optional(),
    OAUTH_BACKEND_CLIENT_ID: z.string().min(1).optional(),
    /** Registered Telegram service client ID; required to accept token-authenticated bot sockets. */
    OAUTH_BOT_CLIENT_ID: z.string().min(1).optional(),
    /** Registered website service client ID; required to accept website problem reports. */
    OAUTH_WEBSITE_CLIENT_ID: z.string().min(1).optional(),
    /** The backend client's private signing key as a JWK (JSON), with `kid` and `alg`. */
    OAUTH_BACKEND_PRIVATE_JWK: z.string().min(1).optional(),
    IDP_SNAPSHOT_POLL_INTERVAL_MS: z.coerce.number().int().min(1000).default(30_000),

    // Process lifecycle (src/runtime). The stop sequence must fit the deployment's termination grace period.
    /**
     * Which implementation drains the association mail outbox (src/associations/delivery/mode.ts): `legacy`, `paused`
     * or `effect`. Any other value fails startup.
     */
    ASSOCIATION_DELIVERY_MODE: associationDeliveryModeEnv,
    /** Readiness is withdrawn this long before the server stops accepting requests, for traffic to move first. */
    SHUTDOWN_READINESS_DELAY_MS: z.coerce.number().int().min(0).max(60_000).default(0),
    /** How long a stop waits for requests and running jobs before aborting them. */
    SHUTDOWN_DRAIN_MS: z.coerce.number().int().min(0).max(300_000).default(15_000),
    /** The whole stop sequence; past it the process exits with what is still open (exit code 124). */
    SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(330_000).default(25_000),
    /** `exit`: an uncaught exception stops the process after bounded cleanup (exit code 70). `log`: log only. */
    UNCAUGHT_EXCEPTION_POLICY: z.enum(["exit", "log"]).default("exit"),
    /** For unexpected unhandled rejections; cancellations are only logged. */
    UNHANDLED_REJECTION_POLICY: z.enum(["exit", "log"]).default("log"),

    // env config
    NODE_ENV: NODE_ENV.default(nodeEnv),
    LOG_LEVEL: z.string().default("DEBUG"),
    USE_DEV_MAILER: z.coerce.boolean().default(true),
  },

  runtimeEnv: process.env,
  /**
   * By default, this library will feed the environment variables directly to
   * the Zod validator.
   *
   * This means that if you have an empty string for a value that is supposed
   * to be a number (e.g. `PORT=` in a ".env" file), Zod will incorrectly flag
   * it as a type mismatch violation. Additionally, if you have an empty string
   * for a value that is supposed to be a string with a default value (e.g.
   * `DOMAIN=` in an ".env" file), the default value will never be applied.
   *
   * In order to solve these issues, we recommend that all new projects
   * explicitly specify this option as true.
   */
  emptyStringAsUndefined: true,
})
