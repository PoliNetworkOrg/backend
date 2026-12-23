import { z } from "zod"

const storedText = (schema: z.ZodString) =>
  schema
    .refine((value) => !value.includes("\u0000"), "Text cannot contain NUL characters")
    .refine((value) => value.isWellFormed(), "Text must be valid Unicode")
const text = storedText(z.string().trim().max(20000))
const commandUuid = z.uuid().transform((id) => id.toLowerCase())
const reason = storedText(z.string().trim().min(1).max(4000))
export const httpUrl = z
  .url()
  .max(2048)
  .refine((value) => !value.includes("\u0000"), "Text cannot contain NUL characters")
  .refine((value) => value.isWellFormed(), "Text must be valid Unicode")
  .refine((s) => /^https?:\/\//i.test(s), "Use an HTTP or HTTPS link")
export const linkSchema = z.object({
  platform: z.enum([
    "website",
    "facebook",
    "instagram",
    "tiktok",
    "x",
    "youtube",
    "telegram",
    "linkedin",
    "spotify",
    "twitch",
    "other",
  ]),
  label: storedText(z.string().trim().min(1).max(100)),
  url: httpUrl,
})
/** An association's contact, by function. Not to be confused with `supportContactsSchema`, PoliNetwork's own. */
export const contactFunction = z.enum(["presidency", "events", "collaborations", "communication", "other"])
/**
 * Who sees a contact: `public` everyone, on the website, once the profile naming it is approved; `associations` the
 * representatives of active associations; `polinetwork` its own representatives and PoliNetwork's approvers.
 */
export const contactVisibility = z.enum(["public", "associations", "polinetwork"])
export const contactSchema = z.object({
  /** Chosen by the client, stable across edits. */
  id: commandUuid,
  function: contactFunction,
  label: storedText(z.string().trim().min(1).max(80)),
  email: z.email().max(320),
  name: storedText(z.string().trim().max(120)).default(""),
  /** Free text. */
  phone: storedText(z.string().trim().max(32)).default(""),
  visibility: contactVisibility,
  /** The representative the contact refers to, if any: an active one when linked. */
  linkedSub: z.string().min(1).max(200).nullable().default(null),
})
export const publicContactSchema = contactSchema.extend({ visibility: z.literal("public") })
export const MAX_PUBLIC_CONTACTS = 10
export const MAX_OTHER_CONTACTS = 20
export const profileSchema = z.object({
  name: storedText(z.string().trim().min(1).max(200)),
  acronym: storedText(z.string().trim().max(50)),
  descriptionIt: text,
  descriptionEn: text,
  logo: httpUrl.nullable(),
  email: z.union([z.literal(""), z.email().max(320)]),
  links: z.array(linkSchema).max(30),
  /** Polimi course codes (`polimi_courses.code`), at most 20, no duplicates. Empty when `crossProgramme`. */
  courses: z
    .array(z.number().int().positive())
    .max(20)
    .refine((values) => new Set(values).size === values.length, "List each course once")
    .default([]),
  /** True when the association refers to every course: `courses` must then be empty. */
  crossProgramme: z.boolean().default(false),
  /** Campus names exactly as in `polimi_courses.campuses`, at most 6, no duplicates. */
  campuses: z
    .array(z.string().min(1).max(64))
    .max(6)
    .refine((values) => new Set(values).size === values.length, "List each campus once")
    .default([]),
  /** The public contacts, reviewed and published with the profile. The others are in `detailSchema.contacts`. */
  contacts: z
    .array(publicContactSchema)
    .max(MAX_PUBLIC_CONTACTS)
    .refine((values) => new Set(values.map((c) => c.id)).size === values.length, "List each contact once")
    .default([]),
})
/**
 * A profile as `save` and `publish` take it. A client that does not know the course fields or the contacts, such as an
 * admin tab opened before they existed, leaves them out: the association keeps its current values. An empty list clears
 * them.
 */
export const profileInputSchema = profileSchema.extend({
  courses: profileSchema.shape.courses.removeDefault().optional(),
  crossProgramme: profileSchema.shape.crossProgramme.removeDefault().optional(),
  campuses: profileSchema.shape.campuses.removeDefault().optional(),
  contacts: profileSchema.shape.contacts.removeDefault().optional(),
})
/**
 * A Politecnico course, as the profile editor offers it. A profile refers to the degree: two codes with the same name,
 * level and school are one degree under two regulations, whichever of them a profile stores.
 */
export const catalogueCourseSchema = z.object({
  code: z.number().int(),
  name: z.string(),
  level: z.enum(["bachelor", "master", "single-cycle"]),
  school: z.enum(["auic", "icat", "3i", "design"]),
  /** The regulation it runs under, as in People: "96/23" for the current courses, "270" for the older ones. */
  regulation: z.string(),
  campuses: z.array(z.string()),
  /** False for a course no longer offered: it stays on the profiles that list it, but cannot be chosen again. */
  active: z.boolean(),
})
export type CatalogueCourse = z.infer<typeof catalogueCourseSchema>
export const coursesSchema = z.object({ courses: z.array(catalogueCourseSchema), campuses: z.array(z.string()) })
export const requestStatus = z.enum(["draft", "submitted", "changes", "approved", "rejected", "withdrawn"])
export const roleSchema = z.enum(["responsible", "collaborator"])
export const memberSchema = z.object({ sub: z.string(), name: z.string(), role: roleSchema, active: z.boolean() })
const digitCount = (value: string) => value.replace(/\D/g, "").length
/** An international number WhatsApp can open (`wa.me/<digits>`): a leading +, then digits and spaces. */
export const whatsappNumberSchema = z
  .string()
  .trim()
  .max(40)
  .regex(/^\+[0-9 ]+$/)
  .refine((value) => digitCount(value) >= 8 && digitCount(value) <= 15)
/** Where applicants can write to PoliNetwork, set by the Direttivo: none until set. */
export const supportContactsSchema = z.object({
  emails: z
    .array(z.email().max(320))
    .max(5)
    .refine((values) => new Set(values.map((value) => value.toLowerCase())).size === values.length),
  whatsapp: z
    .array(whatsappNumberSchema)
    .max(5)
    .refine((values) => new Set(values.map((value) => value.replace(/\D/g, ""))).size === values.length),
})
export type SupportContacts = z.infer<typeof supportContactsSchema>
export const accessVerificationSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("responsible") }),
  z.object({ method: z.literal("email"), email: z.email().max(320) }),
  z.object({
    method: z.literal("phone"),
    phone: z
      .string()
      .trim()
      .max(40)
      .regex(/^\+?[0-9(). -]+$/)
      .refine((value) => {
        const digits = digitCount(value)
        return digits >= 6 && digits <= 15
      }),
  }),
  // The applicant writes to one of PoliNetwork's support contacts, as they were when the request was sent.
  z.object({ method: z.literal("message"), channel: z.enum(["email", "whatsapp"]), to: z.string().trim().max(320) }),
])
export const requesterIdentitySchema = z.object({
  givenName: z.string().optional(),
  familyName: z.string().optional(),
  nameVerified: z.boolean().optional(),
})
export type AccessVerification = z.infer<typeof accessVerificationSchema>
export type RequesterIdentity = z.infer<typeof requesterIdentitySchema>
export const requestSchema = z.object({
  id: z.uuid(),
  redirectId: z.uuid().nullable().default(null),
  kind: z.enum(["registration", "access", "membership", "content"]),
  status: requestStatus,
  by: z.string(),
  byName: z.string(),
  requesterIdentity: requesterIdentitySchema.optional(),
  verification: accessVerificationSchema.optional(),
  responsibleResponse: z.enum(["confirmed", "declined"]).optional(),
  canConfirmAccess: z.boolean().optional(),
  /** Still waiting for a responsible's answer, and some responsible can still give it; otherwise it is PoliNetwork's. */
  awaitingResponsible: z.boolean().optional(),
  /** Approved by accepting a responsible's invitation with the invited account, without PoliNetwork. */
  activatedByInvite: z.boolean().optional(),
  explanation: z.string(),
  response: z.string(),
  reply: z.string().optional(),
  membershipSource: z.enum(["invite", "member"]).optional(),
  staffProposal: z.boolean().optional(),
  profile: profileSchema.nullable(),
  targetSub: z.string().nullable(),
  targetName: z.string().nullable(),
  targetEmail: z.string().default(""),
  role: roleSchema,
  email: z.string(),
  remove: z.boolean(),
  accepted: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  decidedBy: z.string().nullable(),
})
export const eventSchema = z.object({
  requestId: z.uuid().optional(),
  id: z.uuid(),
  at: z.string(),
  actor: z.string(),
  action: z.string(),
  detail: z.string(),
})
export const summarySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  status: z.enum(["pending", "active", "suspended", "archived"]),
  registered: z.boolean(),
  published: z.boolean(),
  /** The published profile's logo. */
  logo: z.string().nullable(),
  role: roleSchema.nullable(),
  pending: z.number(),
  unrepresented: z.boolean(),
  /** Deleted by the Direttivo: only approvers still see it, and may restore it. */
  deletedAt: z.string().nullable(),
  /** The association it was merged into, for one deleted that way. */
  mergedInto: z.uuid().nullable(),
})
/** Whether an association is open to collaborations, and which of its contacts (any visibility) to write to. */
export const collaborationSchema = z.object({
  open: z.boolean(),
  contactId: z.uuid().nullable(),
  updatedAt: z.string().nullable(),
})
export const detailSchema = summarySchema.extend({
  revision: z.number().int(),
  profile: profileSchema,
  publishedProfile: profileSchema.nullable(),
  members: z.array(memberSchema),
  requests: z.array(requestSchema),
  events: z.array(eventSchema),
  /**
   * For its representatives and approvers, empty for anyone else: every contact, the public ones as in the profile being
   * worked on. `stale` when the linked representative no longer represents the association.
   */
  contacts: z.array(contactSchema.extend({ stale: z.boolean() })),
  /** `contactId` only for its representatives and approvers. */
  collaboration: collaborationSchema,
  notes: z.string().nullable(),
  canEdit: z.boolean(),
  canSubmit: z.boolean(),
  canManage: z.boolean(),
  operator: z.boolean(),
})
export const dashboardSchema = z.object({
  operator: z.boolean(),
  associations: z.array(summarySchema),
  requests: z.array(requestSchema.extend({ associationId: z.uuid(), associationName: z.string() })),
})
export const directorySchema = z.array(
  z.object({
    id: z.uuid(),
    name: z.string(),
    logo: z.string().nullable(),
    revision: z.number(),
    courses: z.array(z.number()),
    crossProgramme: z.boolean(),
    campuses: z.array(z.string()),
    canAskResponsible: z.boolean().optional(),
    /** The contacts the viewer may see, public ones as published. Never the representative a contact is linked to. */
    contacts: z.array(contactSchema.omit({ linkedSub: true })),
    /** `contactId` only while open, and only when that contact is among `contacts`. */
    collaboration: collaborationSchema.omit({ updatedAt: true }),
  })
)
export const refSchema = z.object({ id: commandUuid })
export const createSchema = z.object({
  profile: profileSchema,
  explanation: reason,
  submit: z.boolean(),
  commandId: commandUuid,
})
const base = { id: commandUuid, revision: z.number().int().nonnegative(), commandId: commandUuid }
export const commandSchema = z.discriminatedUnion("action", [
  z.object({
    ...base,
    action: z.literal("save"),
    requestId: commandUuid.nullable(),
    profile: profileInputSchema,
    explanation: text,
  }),
  z.object({ ...base, action: z.literal("submit"), requestId: commandUuid }),
  z.object({ ...base, action: z.literal("reply"), requestId: commandUuid, explanation: reason }),
  z.object({ ...base, action: z.literal("withdraw"), requestId: commandUuid }),
  z.object({
    ...base,
    action: z.literal("access"),
    explanation: reason,
    verification: accessVerificationSchema.optional(),
  }),
  z.object({
    ...base,
    action: z.literal("confirmAccess"),
    requestId: commandUuid,
    decision: z.enum(["confirm", "decline"]),
  }),
  z.object({ ...base, action: z.literal("invite"), email: z.email().max(320), role: roleSchema, explanation: reason }),
  z.object({
    ...base,
    action: z.literal("membership"),
    sub: z.string().min(1).max(200),
    role: roleSchema,
    remove: z.boolean(),
    explanation: reason,
  }),
  z.object({ ...base, action: z.literal("redirect"), requestId: commandUuid, destinationId: commandUuid, reason }),
  z.object({
    ...base,
    action: z.literal("review"),
    requestId: commandUuid,
    decision: z.enum(["approve", "changes", "reject"]),
    role: roleSchema.optional(),
    reason,
  }),
  z.object({
    ...base,
    action: z.literal("status"),
    status: z.enum(["active", "suspended", "archived"]),
    hide: z.boolean(),
    reason,
  }),
  z.object({ ...base, action: z.literal("unpublish"), reason }),
  z.object({ ...base, action: z.literal("note"), note: text }),
  z.object({ ...base, action: z.literal("leave"), reason }),
  z.object({ ...base, action: z.literal("revoke"), sub: z.string().min(1).max(200), reason }),
  /**
   * Replaces the association's contacts. Non-public ones are saved at once; public ones go into the profile being worked
   * on, as `save` does, and reach the website once that proposal is approved.
   */
  z.object({
    ...base,
    action: z.literal("contacts"),
    contacts: z.array(contactSchema).max(MAX_PUBLIC_CONTACTS + MAX_OTHER_CONTACTS),
  }),
  /** Open or closed to collaborations, and the contact to write to. Its representatives only, saved at once. */
  z.object({ ...base, action: z.literal("collaboration"), open: z.boolean(), contactId: commandUuid.nullable() }),
  // The Direttivo's direct changes, without a request to approve.
  /** Saves and publishes the profile at once. */
  z.object({ ...base, action: z.literal("publish"), profile: profileInputSchema, note: text }),
  /** Changes an active representative's role. */
  z.object({ ...base, action: z.literal("role"), sub: z.string().min(1).max(200), role: roleSchema, reason }),
  /** Adds the account that uses `email` as a representative at once, without an invitation to accept. */
  z.object({ ...base, action: z.literal("add"), email: z.email().max(320), role: roleSchema, reason }),
  /**
   * Merges this association into `destinationId`: its representatives and calendar events move there, and this one is
   * deleted.
   */
  z.object({ ...base, action: z.literal("merge"), destinationId: commandUuid, reason }),
  /**
   * Deletes the association, keeping its record and history: it leaves every list and the website, its
   * representations end and its open requests close. Its events are hidden with it.
   */
  z.object({ ...base, action: z.literal("delete"), reason }),
  /** Brings a deleted association back, archived: representations stay ended. */
  z.object({ ...base, action: z.literal("restore"), reason }),
])
export const inviteSchema = z.object({ token: z.string().min(32).max(128) })
export const invitationSchema = z.object({ associationName: z.string(), role: roleSchema, expiresAt: z.string() })
export type Contact = z.infer<typeof contactSchema>
export type PublicContact = z.infer<typeof publicContactSchema>
export type Collaboration = z.infer<typeof collaborationSchema>
/** What a merge would move, and leave behind, asked before confirming it. */
export const mergePreviewSchema = z.object({
  /** The source's who represent the destination afterwards, those who already did included. */
  representatives: z.number().int(),
  /** Those who had left the destination or were revoked there: they are not brought back. */
  excludedRepresentatives: z.number().int(),
  /** The destination keeps its own contacts, as its profile: these are erased, for good. */
  droppedContacts: z.number().int(),
})
export type Profile = z.infer<typeof profileSchema>
export type ProfileInput = z.infer<typeof profileInputSchema>
export type Request = z.infer<typeof requestSchema>
export type Detail = z.infer<typeof detailSchema>
export type Command = z.infer<typeof commandSchema>
export type Member = z.infer<typeof memberSchema>
export type Event = z.infer<typeof eventSchema>

// Calendar events. An association proposes them; they reach the website only once PoliNetwork approves them.
// PoliNetwork's Direttivo also prepares events itself (`managedBy: "polinetwork"`): its own, without an association, or
// one an association organizes, which that association must confirm like a co-organizer.
export const eventManager = z.enum(["association", "polinetwork"])
export const eventStatus = z.enum(["draft", "submitted", "changes_requested", "approved", "rejected", "cancelled"])
/** At most milliseconds, as stored: finer digits would be compared and saved differently from what is returned. */
const eventTime = z.iso
  .datetime({ offset: true })
  .refine((s) => !/\.\d{4,}/.test(s), "Give the time to the millisecond at most")
export const eventContentSchema = z.object({
  title: storedText(z.string().trim().max(200)),
  descriptionIt: storedText(z.string().trim().max(5000)),
  descriptionEn: storedText(z.string().trim().max(5000)),
  startsAt: eventTime.nullable(),
  endsAt: eventTime.nullable(),
  online: z.boolean(),
  /** Where it takes place, as the association writes it (a room, an address). */
  venue: storedText(z.string().trim().max(300)),
  link: z.union([z.literal(""), httpUrl]),
  poster: httpUrl.nullable(),
  /** Other registered associations invited to co-organize the event. */
  coOrganizerIds: z.array(commandUuid).max(10),
})
export const eventTransitionSchema = z.object({
  id: z.uuid(),
  /**
   * A status change, or a comment that leaves the status as it is. `deleted` records who deleted the event and why: no
   * one sees a deleted event, so it never reaches a response. `collaboration` is a co-organizer's answer to its
   * invitation; `restored` is PoliNetwork refusing a change to a published event, whose approved version comes back.
   */
  kind: z.enum(["transition", "comment", "deleted", "collaboration", "restored"]),
  from: eventStatus.nullable(),
  to: eventStatus.nullable(),
  at: z.string(),
  actorName: z.string(),
  note: z.string(),
  /** Only operators see internal notes. */
  internal: z.boolean(),
})
/**
 * A co-organizer's answer for the current submission. `legacy`: added before co-organizers were asked, so it counts as
 * confirmed until the event is sent to PoliNetwork again. `polinetwork`: the Direttivo published its own event without
 * waiting for this association, which is credited all the same.
 */
export const eventCollaborationDecision = z.enum(["confirmed", "declined", "legacy", "polinetwork"])
export type EventCollaborationDecision = z.infer<typeof eventCollaborationDecision>

export const calendarEventSchema = z.object({
  id: z.uuid(),
  /** Null for PoliNetwork's own event, which `associationName` then names "PoliNetwork". */
  associationId: z.uuid().nullable(),
  associationName: z.string(),
  managedBy: eventManager,
  /**
   * For an event the Direttivo prepared for an association: that association's answer, which publication always needs
   * (no override). Null otherwise.
   */
  organizerConsent: z.object({ decision: eventCollaborationDecision.nullable(), canRespond: z.boolean() }).nullable(),
  coOrganizers: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      decision: eventCollaborationDecision.nullable(),
      canRespond: z.boolean(),
    })
  ),
  status: eventStatus,
  revision: z.number().int(),
  content: eventContentSchema,
  createdByName: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  transitions: z.array(eventTransitionSchema),
  /**
   * The version on the website's calendar, as PoliNetwork last approved it, with the co-organizers credited there (those
   * that confirmed). It stays online while a change is prepared and reviewed, until it is approved, cancelled or
   * deleted. Null when the event was never approved.
   */
  published: z
    .object({
      content: eventContentSchema,
      approvedAt: z.string(),
      coOrganizers: z.array(z.object({ id: z.uuid(), name: z.string() })),
    })
    .nullable(),
  /**
   * The viewer represents an invited association only (a co-organizer, or the organizer of an event the Direttivo
   * prepared). Invited associations see an event, read-only, once it has been sent for the first time.
   */
  coOrganizer: z.boolean(),
  canEdit: z.boolean(),
  canSubmit: z.boolean(),
  canWithdraw: z.boolean(),
  /**
   * The Direttivo publishes its own event at once: no association is asked or emailed, and those that have not answered
   * are credited (`polinetwork`).
   */
  canPublish: z.boolean(),
  canCancel: z.boolean(),
  canDelete: z.boolean(),
  canComment: z.boolean(),
  operator: z.boolean(),
})
export const calendarEventListSchema = z.array(calendarEventSchema)
export const eventListSchema = z.object({ associationId: commandUuid })
export const eventQueueSchema = z.object({ status: eventStatus.optional() })
/** The client picks the event's ID, so a retried creation finds the event it already made. */
export const eventCreateSchema = z.object({ id: commandUuid, associationId: commandUuid, content: eventContentSchema })
/** The Direttivo's own event: organized by PoliNetwork (`associationId: null`) or by an active association. */
export const eventCreateAsPoliNetworkSchema = z.object({
  id: commandUuid,
  associationId: commandUuid.nullable(),
  content: eventContentSchema,
})
const eventBase = { id: commandUuid, revision: z.number().int().nonnegative() }
const note = storedText(z.string().trim().max(4000))
export const eventCommandSchema = z.discriminatedUnion("action", [
  z.object({ ...eventBase, action: z.literal("save"), content: eventContentSchema }),
  z.object({ ...eventBase, action: z.literal("submit") }),
  z.object({ ...eventBase, action: z.literal("withdraw") }),
  /** The Direttivo's own event, published at once without asking or emailing anyone (`canPublish`). */
  z.object({ ...eventBase, action: z.literal("publish") }),
  z.object({
    ...eventBase,
    action: z.literal("respondCollaboration"),
    associationId: commandUuid,
    accept: z.boolean(),
  }),
  z.object({ ...eventBase, action: z.literal("changes"), note: reason }),
  z.object({
    ...eventBase,
    action: z.literal("approve"),
    note,
    /**
     * Publish although some co-organizers have not confirmed: they are then not credited on the website. A precaution
     * for PoliNetwork, which must explain it in the note.
     */
    overrideConsent: z.boolean().optional(),
  }),
  z.object({ ...eventBase, action: z.literal("reject"), note: reason }),
  z.object({ ...eventBase, action: z.literal("cancel"), note }),
  z.object({ ...eventBase, action: z.literal("delete"), note }),
  z.object({ ...eventBase, action: z.literal("comment"), note: reason, internal: z.boolean() }),
])
export type EventStatus = z.infer<typeof eventStatus>
export type EventManager = z.infer<typeof eventManager>
export type EventContent = z.infer<typeof eventContentSchema>
export type EventTransition = z.infer<typeof eventTransitionSchema>
export type EventCommand = z.infer<typeof eventCommandSchema>

// Promotion requests (RRI reg. 4 art. 7): an association asks PoliNetwork to post a message in its channels and groups; a
// reviewer (`associations:promotions:review`) confirms the Telegram groups, schedules it and marks it published once
// posted by hand.
export const promotionStatuses = [
  "draft",
  "submitted",
  "changes_requested",
  "approved",
  "scheduled",
  "published",
  "rejected",
  "withdrawn",
] as const
export const promotionStatus = z.enum(promotionStatuses)
/** Telegram's limits: a message, or the caption of a photo (a promotion with a poster). */
export const PROMOTION_TEXT_MAX = 4096
export const PROMOTION_CAPTION_MAX = 1024
export const PROMOTION_TITLE_MAX = 120
/** At submission, the desired date is at least this far ahead. */
export const PROMOTION_MIN_NOTICE_DAYS = 3
/** RRI c. 8: two promotions in the same Telegram group at least this far apart, whichever association sent them. */
export const PROMOTION_GROUP_GAP_DAYS = 15
export const MAX_PROMOTION_TARGETS = 10
export const promotionLevels = ["bachelor", "master", "single-cycle", "bachelor-master"] as const
/** The channel types of c. 5, in the order the form offers them. */
export const promotionTargetKinds = [
  "poliassociazioni",
  "courseBroadcast",
  "courseAll",
  "levelGeneral",
  "examGroup",
  "other",
] as const
/**
 * The target kinds that always name a Telegram group. The 15-day rule covers their groups, and the one confirmed for an
 * "other", if any; never channels.
 */
export const PROMOTION_GROUP_KINDS = ["courseAll", "levelGeneral", "examGroup"] as const
export const promotionTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("poliassociazioni") }),
  z.object({ kind: z.literal("courseBroadcast"), courseCode: z.number().int() }),
  z.object({ kind: z.literal("courseAll"), courseCode: z.number().int() }),
  z.object({ kind: z.literal("levelGeneral"), level: z.enum(promotionLevels) }),
  /** An exam's code in `polimi_exams` (six digits), optionally narrowed to one course's tracks. */
  z.object({
    kind: z.literal("examGroup"),
    examCode: z.string().regex(/^[0-9]{6}$/),
    courseCode: z.number().int().nullable(),
  }),
  z.object({ kind: z.literal("other"), description: storedText(z.string().trim().min(1).max(300)) }),
])
const promotionInstant = z.iso
  .datetime({ offset: true })
  .refine((s) => !/\.\d{4,}/.test(s), "Give the time to the millisecond at most")
export const promotionContentSchema = z
  .object({
    title: storedText(z.string().trim().min(1).max(PROMOTION_TITLE_MAX)),
    /** The message as posted. */
    text: storedText(z.string().trim().min(1).max(PROMOTION_TEXT_MAX)),
    link: httpUrl.nullable(),
    /** Only a poster uploaded through the portal, or the poster of the event the promotion comes from. */
    poster: httpUrl.nullable(),
    targets: z.array(promotionTargetSchema).min(1).max(MAX_PROMOTION_TARGETS),
    desiredAt: promotionInstant,
    deadlineAt: promotionInstant.nullable(),
    noteForReviewers: storedText(z.string().trim().max(1000)).default(""),
  })
  .refine((c) => c.poster === null || c.text.length <= PROMOTION_CAPTION_MAX, {
    message: "A message with a poster is at most 1024 characters",
    path: ["text"],
  })
/** A confirmed destination: for a group target, a Telegram group the bot knows; for "other", one or just a name; for a channel, a name. */
export const promotionGroupChoiceSchema = z.object({
  targetIndex: z.number().int().nonnegative(),
  telegramId: z.number().int().nullable(),
  title: storedText(z.string().trim().min(1).max(200)),
})
export const promotionTransitionSchema = z.object({
  id: z.string(),
  /** A status change, or a comment that leaves the status as it is. */
  kind: z.enum(["transition", "comment"]),
  from: promotionStatus.nullable(),
  to: promotionStatus.nullable(),
  at: z.string(),
  actorName: z.string(),
  /** The reason, the comment, or empty. */
  body: z.string(),
  /** Only reviewers see internal notes: the backend never sends them to anyone else. */
  internal: z.boolean(),
  /** What the command set: the scheduled time (`at`). */
  data: z.object({ at: z.string().optional() }).nullable().default(null),
})
export const promotionPublishedSchema = z.object({
  at: z.string(),
  /** One per confirmed group: the message's link (`t.me/...`), or null when the group has none. */
  links: z.array(z.object({ telegramId: z.number().int().nullable(), title: z.string(), url: httpUrl.nullable() })),
})
export const promotionSchema = z.object({
  id: z.uuid(),
  associationId: z.uuid(),
  associationName: z.string(),
  /** The calendar event it promotes, when it was created from one. */
  eventId: z.uuid().nullable().default(null),
  status: promotionStatus,
  revision: z.number().int(),
  content: promotionContentSchema,
  authorName: z.string(),
  /** The groups the reviewer confirmed at approval, rewritten by later commands; null before. */
  resolution: z
    .object({ groups: z.array(promotionGroupChoiceSchema) })
    .nullable()
    .default(null),
  scheduledAt: z.string().nullable().default(null),
  published: promotionPublishedSchema.nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Internal notes only for reviewers. The lists leave the history out. */
  transitions: z.array(promotionTransitionSchema).default([]),
  /** The association's published courses, for the course discount of phase 6. */
  associationCourses: z.array(z.number()).default([]),
  /** The viewer reviews promotions (`admin:access` and `associations:promotions:review`). */
  reviewer: z.boolean().default(false),
  /** The viewer's own commands as a representative, as the backend allows them now. */
  canEdit: z.boolean().default(false),
  canSubmit: z.boolean().default(false),
  canWithdraw: z.boolean().default(false),
  canComment: z.boolean().default(false),
})
export const promotionListSchema = z.array(promotionSchema)
export const promotionListInputSchema = z.object({ associationId: commandUuid })
/** The reviewers' queue: every association, optionally one status and a range of desired dates. */
export const promotionQueueSchema = z.object({
  status: promotionStatus.optional(),
  from: promotionInstant.optional(),
  to: promotionInstant.optional(),
})
/** The client picks the ID when the form opens, so a retried creation finds the promotion it already made. */
export const promotionCreateSchema = z.object({
  id: commandUuid,
  associationId: commandUuid,
  content: promotionContentSchema,
  eventId: commandUuid.optional(),
})
const promotionBase = { id: commandUuid, revision: z.number().int().nonnegative() }
export const promotionCommandSchema = z.discriminatedUnion("action", [
  z.object({ ...promotionBase, action: z.literal("save"), content: promotionContentSchema }),
  z.object({ ...promotionBase, action: z.literal("submit") }),
  z.object({ ...promotionBase, action: z.literal("withdraw") }),
  z.object({ ...promotionBase, action: z.literal("comment"), body: reason, internal: z.boolean().default(false) }),
  z.object({ ...promotionBase, action: z.literal("requestChanges"), reason }),
  z.object({
    ...promotionBase,
    action: z.literal("approve"),
    groups: z.array(promotionGroupChoiceSchema).min(1).max(100),
  }),
  z.object({ ...promotionBase, action: z.literal("reject"), reason }),
  z.object({ ...promotionBase, action: z.literal("schedule"), at: promotionInstant }),
  z.object({
    ...promotionBase,
    action: z.literal("markPublished"),
    at: promotionInstant,
    links: z.array(z.object({ resolutionIndex: z.number().int().nonnegative(), url: httpUrl.nullable() })).max(100),
  }),
])
/** Before approving or scheduling: the conflicts the 15-day rule would refuse, changing nothing. */
export const promotionCheckGroupsSchema = z.object({
  promotionId: commandUuid,
  groups: z.array(promotionGroupChoiceSchema).max(100),
  at: promotionInstant,
})
export const promotionConflictSchema = z.object({
  telegramId: z.number().int(),
  title: z.string(),
  promotionId: z.uuid(),
  associationName: z.string(),
  /** When the other promotion is (or was) posted there. */
  at: z.string(),
  /** The first time at or after the requested one with no promotion in that group within 15 days. */
  nextFreeAt: z.string(),
})
export const promotionCheckResultSchema = z.object({ conflicts: z.array(promotionConflictSchema) })
export const promotionGroupSearchSchema = z.object({ query: storedText(z.string().trim().min(2).max(100)) })
export const promotionGroupSchema = z.object({
  telegramId: z.number().int(),
  title: z.string(),
  tag: z.string().nullable().default(null),
  labels: z.array(z.string()).default([]),
})
export const promotionGroupListSchema = z.array(promotionGroupSchema)
export const promotionExamSearchSchema = z.object({
  query: storedText(z.string().trim().min(2).max(100)),
  courseCode: z.number().int().optional(),
})
export const promotionExamSchema = z.object({ examCode: z.string(), nameIt: z.string(), nameEn: z.string() })
export const promotionExamListSchema = z.array(promotionExamSchema)
export type PromotionStatus = z.infer<typeof promotionStatus>
export type PromotionTarget = z.infer<typeof promotionTargetSchema>
export type PromotionContent = z.infer<typeof promotionContentSchema>
export type PromotionGroupChoice = z.infer<typeof promotionGroupChoiceSchema>
export type PromotionTransition = z.infer<typeof promotionTransitionSchema>
export type PromotionPublished = z.infer<typeof promotionPublishedSchema>
export type Promotion = z.infer<typeof promotionSchema>
export type PromotionQueueFilter = z.infer<typeof promotionQueueSchema>
export type PromotionCommand = z.infer<typeof promotionCommandSchema>
export type PromotionConflict = z.infer<typeof promotionConflictSchema>
export type PromotionGroup = z.infer<typeof promotionGroupSchema>
export type PromotionExam = z.infer<typeof promotionExamSchema>

/**
 * What an account may have to do ("Da fare"). A client shows a kind it does not know generically, so kinds can be added
 * here first.
 */
export const homeItemKinds = [
  "profile.changes",
  "profile.draft",
  "profile.toSubmit",
  "profile.unpublished",
  "access.toConfirm",
  "request.changes",
  "contact.stale",
  "event.toAnswer",
  "event.changes",
  "event.draft",
  "event.upcoming",
  "promotion.changes",
  "promotion.draft",
  "promotion.scheduled",
  "promotion.published",
] as const
export const homeItemSchema = z.object({
  kind: z.enum(homeItemKinds),
  associationId: z.uuid(),
  associationName: z.string(),
  /** The request, event, promotion or contact the item is about, when there is one. */
  targetId: z.string().nullable(),
  /** "action": someone waits on this account. "todo": unfinished work. "info": no action needed. */
  urgency: z.enum(["action", "todo", "info"]),
  /** When it matters: an event's start, a promotion's publication, or when a request was opened. */
  at: z.string().nullable(),
})
const homeCount = z.number().int().nonnegative()
export const homeSchema = z.object({
  /** By urgency, then `at` (undated last), then the association's name. */
  items: z.array(homeItemSchema),
  /** How long the approvers' queues are. Null for everyone else; a counter is there only for who reviews its queue. */
  counters: z
    .object({
      /** Profile proposals to review (`associations:review`, as the next three). */
      profiles: homeCount.optional(),
      registrations: homeCount.optional(),
      /** Access and representative requests waiting for the Direttivo, not for a responsible or an invited person. */
      access: homeCount.optional(),
      events: homeCount.optional(),
      /** Promotion requests waiting for a decision (`associations:promotions:review`, as the next two). */
      promotions: homeCount.optional(),
      /** Approved, not yet scheduled. */
      promotionsToSchedule: homeCount.optional(),
      /** Scheduled, and past their time without being marked published. */
      promotionsOverdue: homeCount.optional(),
    })
    .nullable(),
})
export type HomeItemKind = (typeof homeItemKinds)[number]
export type HomeItem = z.infer<typeof homeItemSchema>
export type Home = z.infer<typeof homeSchema>
