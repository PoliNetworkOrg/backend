import { createEnv } from "@t3-oss/env-core"
import { z } from "zod"
import { DATABASE_ENV } from "@/db/connection-env"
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
    /** Azure Translator, for the messages on Telegram moderation cards. Without both, none is translated. */
    AZURE_TRANSLATOR_KEY: z.string().min(1).optional(),
    AZURE_TRANSLATOR_REGION: z.string().min(1).optional(),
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
    /** The public website's origin, for the addresses of the blog's posts, their short links and the previews of drafts. */
    WEBSITE_URL: z
      .url({ protocol: /^https?$/ })
      .refine((url) => URL.parse(url)?.href === `${URL.parse(url)?.origin}/`, "Only the origin, without a path")
      .default("https://polinetwork.org"),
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
    /** Off leaves every exam the matchers find for a group in the suggestion queue, exact names included. */
    GROUPS_EXAM_AUTO_ACCEPT: z.enum(["on", "off"]).default("on"),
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

    // Short links on polinet.cc (src/polinetcc): the groups' and the blog's, each off unless the URL and its token are set.
    /** With the `/api` path. In production the in-cluster address, which Cloudflare's rules never reach. */
    POLINETCC_API_URL: z.url({ protocol: /^https?$/ }).optional(),
    /** A polinet.cc service token (`pns_...`) of the groups' namespace. */
    POLINETCC_API_TOKEN: z.string().min(1).optional(),
    /** Only for building the URLs we hand out. */
    POLINETCC_PUBLIC_URL: z.url({ protocol: /^https?$/ }).default("https://polinet.cc"),
    POLINETCC_GROUPS_NAMESPACE: z
      .string()
      .regex(/^[a-z0-9]{1,8}$/, "1 to 8 lower-case letters or digits")
      .default("g"),
    /** A service token of the blog's namespace: each one writes only in its own. */
    POLINETCC_BLOG_TOKEN: z.string().min(1).optional(),
    POLINETCC_BLOG_NAMESPACE: z
      .string()
      .regex(/^[a-z0-9]{1,8}$/, "1 to 8 lower-case letters or digits")
      .default("b"),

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
