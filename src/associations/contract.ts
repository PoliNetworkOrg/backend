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
  /** For approvers, false for anyone else: a handover is in progress. */
  handoverOngoing: z.boolean(),
})
/** What `handoverConfirm` records. */
export const handoverSteps = ["contacts", "openItems"] as const
/** The guided handover of an association, from a responsible who is leaving that role to another. */
export const handoverSchema = z.object({
  id: z.uuid(),
  /** The responsible who started it, the only one who confirms its steps and completes it. */
  outgoingSub: z.string(),
  startedAt: z.string(),
  contactsConfirmedAt: z.string().nullable(),
  openItemsReviewedAt: z.string().nullable(),
})
export const handoverChecklistSchema = z.object({
  /** Another active responsible exists. */
  successorReady: z.boolean(),
  /** The open requests that would make someone responsible, among those in `requests`. */
  pendingSuccessors: z.array(
    z.object({
      requestId: z.uuid(),
      kind: z.enum(["invitation", "access", "role"]),
      name: z.string(),
      status: requestStatus,
      /** An invitation already accepted, waiting for PoliNetwork. */
      accepted: z.boolean(),
    })
  ),
  /**
   * The contacts to review: linked to the outgoing responsible, or with a name or a phone number. From `contacts`, or
   * only from `publishedProfile` when the website still shows one an open proposal removes or changes.
   */
  personalContacts: z.array(z.uuid()),
  /** What stays with the association: open profile proposals, its own events not decided yet nor over, promotions not published. */
  openItems: z.object({
    profileRequests: z.array(z.object({ id: z.uuid(), title: z.string(), status: requestStatus })),
    events: z.array(z.object({ id: z.uuid(), title: z.string(), status: z.string() })),
    promotions: z.array(z.object({ id: z.uuid(), title: z.string(), status: z.string() })),
  }),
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
  /** The handover in progress, for its representatives and approvers. */
  handover: handoverSchema.nullable(),
  /** Only for the outgoing responsible of the handover in progress. */
  handoverChecklist: handoverChecklistSchema.nullable(),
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
  // The guided handover: an active responsible starts it, and only they confirm its steps and complete it.
  z.object({ ...base, action: z.literal("handoverStart") }),
  /** `contactIds`, for `contacts`: the personal contacts reviewed, which must still be the current ones. */
  z.object({
    ...base,
    action: z.literal("handoverConfirm"),
    step: z.enum(handoverSteps),
    contactIds: z
      .array(commandUuid)
      // The proposal's public contacts, the published ones it removes and the others.
      .max(2 * MAX_PUBLIC_CONTACTS + MAX_OTHER_CONTACTS)
      .default([]),
  }),
  /** Needs both steps and another active responsible. `leave` also ends the representation, as the `leave` action. */
  z.object({ ...base, action: z.literal("handoverComplete"), leave: z.boolean() }),
  /** By the outgoing responsible, or by an approver, who must give a reason. */
  z.object({
    ...base,
    action: z.literal("handoverCancel"),
    reason: storedText(z.string().trim().max(4000)).default(""),
  }),
])
export const inviteSchema = z.object({ token: z.string().min(32).max(128) })
export const invitationSchema = z.object({ associationName: z.string(), role: roleSchema, expiresAt: z.string() })
export type Contact = z.infer<typeof contactSchema>
export type PublicContact = z.infer<typeof publicContactSchema>
export type Collaboration = z.infer<typeof collaborationSchema>
export type Handover = z.infer<typeof handoverSchema>
export type HandoverChecklist = z.infer<typeof handoverChecklistSchema>
export type HandoverStep = (typeof handoverSteps)[number]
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

// Promotion credits (RRI reg. 4 art. 7 c. 4–7 and 10). Every amount is an integer in hundredths of a credit
// (0.25 = 25). On or off with the switch `association-credits`.
/** The general credits, and the bonus spendable only in the small courses the rules list (c. 7). */
export const creditBuckets = ["general", "bonus"] as const
export const creditBucket = z.enum(creditBuckets)
export const creditEntryKinds = ["grant", "bonus", "expiry", "debit", "reversal", "adjustment", "sanction"] as const
export const creditEntryKind = z.enum(creditEntryKinds)
/** The most any amount in the rules or an adjustment may be: 1000 credits. */
export const CREDIT_MAX = 100_000
const credits = z.number().int().min(0).max(CREDIT_MAX)
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
/** A semester's first day in Europe/Rome, the same every year: never 29 February. */
export const semesterStartSchema = z
  .object({ month: z.number().int().min(1).max(12), day: z.number().int().min(1).max(31) })
  .refine((s) => s.day <= DAYS_IN_MONTH[s.month - 1], "Choose a day every year has")
/** The target kinds with a fixed cost (c. 5); "other" is priced by the reviewer at approval. */
export const creditCostKinds = [
  "levelGeneral",
  "courseAll",
  "examGroup",
  "courseBroadcast",
  "poliassociazioni",
] as const
export const creditRulesSchema = z.object({
  /** The switch `association-credits`. Read only: saving rules that change it is refused. */
  enabled: z.boolean(),
  /** What every registered association gets each semester (c. 4): it doesn't accumulate. */
  semesterGrant: credits,
  semesterStarts: z
    .array(semesterStartSchema)
    .min(1)
    .max(4)
    .refine(
      (starts) => new Set(starts.map((s) => `${s.month}-${s.day}`)).size === starts.length,
      "Semester starts must be different"
    ),
  costs: z.object({
    levelGeneral: credits,
    courseAll: credits,
    examGroup: credits,
    courseBroadcast: credits,
    poliassociazioni: credits,
  }),
  /** The cost in a course the association lists, as a percentage (c. 6). */
  ownCourseMultiplierPercent: z.number().int().min(0).max(100),
  /** Associations of small courses (c. 7): this much more a semester, spendable only in those courses. */
  bonus: z.object({
    amount: credits,
    courseCodes: z
      .array(z.number().int())
      .max(500)
      .refine((codes) => new Set(codes).size === codes.length, "List each course once"),
  }),
  /** The grants a sanction skips (c. 10). */
  sanctionSemesters: z.number().int().min(0).max(10),
})
/** `from`: the rules the change was made on, refused when they are no longer the ones in force, whatever `enabled` is. */
export const creditSaveRulesSchema = z.object({ rules: creditRulesSchema, from: creditRulesSchema })
/** A semester, named by its first day: `2027-02-01`. */
export const creditPeriod = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
export const creditBreakdownSchema = z.object({
  targetIndex: z.number().int().nonnegative(),
  /** Null for an "other" target the reviewer hasn't priced yet. */
  amount: z.number().int().nullable(),
  /** The course discount applied. */
  multiplied: z.boolean(),
  bucket: creditBucket,
})
export const promotionCostSchema = z.object({
  /** The priced targets' total. */
  estimate: z.number().int(),
  /** Some "other" target waits for the reviewer's price. */
  unpriced: z.boolean(),
  breakdown: z.array(creditBreakdownSchema),
  /** What approval debited, from the confirmed groups, and in which semester. */
  final: z
    .object({ amount: z.number().int(), period: creditPeriod, breakdown: z.array(creditBreakdownSchema) })
    .nullable()
    .default(null),
})
export const creditEntrySchema = z.object({
  id: z.string(),
  period: creditPeriod,
  kind: creditEntryKind,
  bucket: creditBucket,
  /** Signed: a debit is negative. */
  amount: z.number().int(),
  promotionId: z.uuid().nullable().default(null),
  promotionTitle: z.string().nullable().default(null),
  reversesId: z.string().nullable().default(null),
  reason: z.string().nullable().default(null),
  at: z.string(),
})
export const creditSanctionSchema = z.object({
  /** The first semester without a grant, and how many. */
  fromPeriod: creditPeriod,
  periods: z.number().int(),
  reason: z.string(),
  at: z.string(),
})
export const creditAccountSchema = z.object({
  associationId: z.uuid(),
  /** The last semester the Direttivo opened, null before the first. */
  period: creditPeriod.nullable(),
  balance: z.object({ general: z.number().int(), bonus: z.number().int() }),
  /**
   * What the association's submitted requests are expected to take from each bucket, by their estimates: they share one
   * bonus, and what they leave of each is what another request can count on.
   */
  expected: z.object({ general: z.number().int(), bonus: z.number().int() }),
  /** The association's published courses, which the course discount and the bonus read. */
  courses: z.array(z.number().int()).default([]),
  /** A sanction still skipping grants, if any. */
  sanction: creditSanctionSchema.nullable().default(null),
  /** Newest first. */
  entries: z.array(creditEntrySchema),
})
export const creditAccountInputSchema = z.object({ associationId: commandUuid })
export const creditOverviewSchema = z.object({
  /**
   * The semester running today (Europe/Rome), and whether its grant has run: the last one opened keeps its first day
   * when the rules move their starts, until another begins.
   */
  current: creditPeriod,
  open: z.boolean(),
  /** Every semester opened, newest first. */
  periods: z.array(z.object({ period: creditPeriod, openedAt: z.string(), openedByName: z.string() })),
  associations: z.array(
    z.object({
      associationId: z.uuid(),
      name: z.string(),
      general: z.number().int(),
      bonus: z.number().int(),
      lastGrant: creditPeriod.nullable(),
      /** The last semester a sanction skips, while one does. */
      sanctionedUntil: creditPeriod.nullable().default(null),
    })
  ),
})
export const creditOpenPeriodSchema = z.object({ period: creditPeriod, dryRun: z.boolean() })
export const creditOpenPeriodResultSchema = z.object({
  period: creditPeriod,
  dryRun: z.boolean(),
  /** The semester had already been opened: only associations still without its grant get one. */
  alreadyOpen: z.boolean(),
  /** Associations granted, those also given the bonus, and those excluded by a sanction. */
  granted: z.number().int(),
  bonus: z.number().int(),
  sanctioned: z.number().int(),
})
/** The longest reason of an adjustment or a sanction. */
export const CREDIT_REASON_MAX = 1000
const creditReason = storedText(z.string().trim().min(1).max(CREDIT_REASON_MAX))
/** `id`, chosen by the client, names the adjustment or the sanction: sent again, it is recorded once. */
export const creditAdjustSchema = z.object({
  id: commandUuid,
  associationId: commandUuid,
  bucket: creditBucket,
  amount: z
    .number()
    .int()
    .min(-CREDIT_MAX)
    .max(CREDIT_MAX)
    .refine((amount) => amount !== 0, "Give an amount"),
  reason: creditReason,
})
export const creditSanctionInputSchema = z.object({ id: commandUuid, associationId: commandUuid, reason: creditReason })

// Promotion requests (RRI reg. 4 art. 7): an association asks PoliNetwork to post a message in its channels and groups; a
// reviewer (`associations:promotions:review`) confirms the groups, schedules it and marks it published once posted by
// hand; the bot can post in the Telegram ones.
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
/** RRI c. 8: two promotions in the same Telegram or WhatsApp group at least this far apart, whichever association sent them. */
export const PROMOTION_GROUP_GAP_DAYS = 15
export const MAX_PROMOTION_TARGETS = 10
/** The groups one request may choose, over all its targets. */
export const MAX_PROMOTION_GROUPS = 100
/** What a reviewer confirms at most: every chosen group, and a name for each target without groups. */
const MAX_CONFIRMED_GROUPS = MAX_PROMOTION_GROUPS + MAX_PROMOTION_TARGETS
export const PROMOTION_GROUP_TITLE_MAX = 200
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
 * The target kinds that always name a Telegram or WhatsApp group. The 15-day rule covers their groups, and the one confirmed for an
 * "other", if any; never channels.
 */
export const PROMOTION_GROUP_KINDS = ["courseAll", "levelGeneral", "examGroup"] as const
export const promotionPlatform = z.enum(["tg", "wa"])
const promotionGroupRef = {
  platform: promotionPlatform,
  /** The chat's ID on Telegram, the directory's own ID on WhatsApp. */
  id: z.number().int(),
}
/** A group the association asks for. The backend saves its own title of the group, never the client's. */
export const promotionTargetGroupSchema = z.object({
  ...promotionGroupRef,
  title: storedText(z.string().trim().max(PROMOTION_GROUP_TITLE_MAX)),
})
/** The groups chosen for a target; none leaves the choice to the reviewer. */
const targetGroups = z.array(promotionTargetGroupSchema).max(MAX_PROMOTION_GROUPS).default([])
export const promotionTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("poliassociazioni") }),
  z.object({ kind: z.literal("courseBroadcast"), courseCode: z.number().int() }),
  z.object({ kind: z.literal("courseAll"), courseCode: z.number().int(), groups: targetGroups }),
  z.object({ kind: z.literal("levelGeneral"), level: z.enum(promotionLevels), groups: targetGroups }),
  /** An exam's code in `polimi_exams` (six digits), optionally narrowed to one course's tracks. */
  z.object({
    kind: z.literal("examGroup"),
    examCode: z.string().regex(/^[0-9]{6}$/),
    courseCode: z.number().int().nullable(),
    groups: targetGroups,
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
/**
 * A confirmed destination: for a group target, a Telegram group the bot knows or a WhatsApp group of the directory; for
 * "other", one or just a name; for a channel, a name.
 */
export const promotionGroupChoiceSchema = z.object({
  targetIndex: z.number().int().nonnegative(),
  telegramId: z.number().int().nullable(),
  /** `wa_groups.group_id`, instead of `telegramId`, which is then null. */
  whatsappId: z.number().int().positive().optional(),
  title: storedText(z.string().trim().min(1).max(PROMOTION_GROUP_TITLE_MAX)),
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
  /**
   * What the command set: the scheduled time (`at`); for a rejection or withdrawal after an approval that charged
   * credits, whether they came back (only in the semester that paid them, to an association not sanctioned since).
   */
  data: z
    .object({ at: z.string().optional(), credits: z.enum(["returned", "notReturned"]).optional() })
    .nullable()
    .default(null),
})
export const promotionPublishedSchema = z.object({
  at: z.string(),
  /** One per confirmed group: the message's link (`t.me/...`), or null when the group has none. */
  links: z.array(
    z.object({
      telegramId: z.number().int().nullable(),
      whatsappId: z.number().int().optional(),
      title: z.string(),
      url: httpUrl.nullable(),
    })
  ),
})
/** Who posts in the promotion's Telegram groups at the scheduled time. WhatsApp groups and channels are always by hand. */
export const promotionDeliveryMode = z.enum(["manual", "bot"])
/**
 * `pending`: waits for its time, or for another attempt. `sending`: the bot was asked. `sent`: posted. `failed`: certainly
 * not posted, and a reviewer can try again. `unknown`: it may have been posted, and a reviewer has to look.
 */
export const promotionDeliveryState = z.enum(["pending", "sending", "sent", "failed", "unknown"])
/** Why a group is where it is. A client shows one it does not know generically, so reasons can be added here first. */
export const promotionDeliveryReason = z.enum([
  // From the bot. `rate_limited`: it cannot send right now, for Telegram's limit or a passing problem of its own (its
  // Redis, the posters' storage).
  "not_in_group",
  "no_rights",
  "rate_limited",
  "invalid",
  /** Not posted within an hour of its time. */
  "late",
  /** No bot was connected: still pending. */
  "offline",
  /** The bot did not answer, or the backend stopped while it was asking. */
  "no_answer",
  /** A reviewer looked, and it was not posted. */
  "not_posted",
  "association_inactive",
  /** The promotion was closed before its turn. */
  "cancelled",
])
export const promotionDeliverySchema = z.object({
  telegramId: z.number().int(),
  title: z.string(),
  state: promotionDeliveryState,
  /** How many times the bot was asked. */
  attempts: z.number().int(),
  messageId: z.number().int().nullable(),
  link: httpUrl.nullable(),
  reason: promotionDeliveryReason.nullable(),
  /** The bot posts there only before this time. */
  notAfter: z.string(),
  updatedAt: z.string(),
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
  /** The association's published courses, for the course discount. */
  associationCourses: z.array(z.number()).default([]),
  /** With credits on: the estimate, and the final cost once approved. Null with credits off. */
  cost: promotionCostSchema.nullable().default(null),
  /**
   * For a reviewer reading one promotion: the chosen groups that no exam link or label ties to their target's exam,
   * course or level. A warning to look at them, as links and labels are incomplete. Empty in the lists.
   */
  unlinkedGroups: z.array(z.object({ targetIndex: z.number().int(), ...promotionGroupRef })).default([]),
  /** Who posts it, as scheduled: `manual` before. */
  delivery: promotionDeliveryMode.default("manual"),
  /** With `delivery: "bot"`, what everyone may see of each Telegram group: whether it was posted, and the message's link. */
  posts: z
    .array(z.object({ telegramId: z.number().int(), title: z.string(), posted: z.boolean(), link: httpUrl.nullable() }))
    .default([]),
  /** The same groups for a reviewer; empty for anyone else. */
  deliveries: z.array(promotionDeliverySchema).default([]),
  /** For a reviewer: how many groups wait for them, to try again (`failed`) or to look (`unknown`). */
  deliveryIssues: z
    .object({ failed: z.number().int().nonnegative(), unknown: z.number().int().nonnegative() })
    .default({ failed: 0, unknown: 0 }),
  /** The viewer can schedule it with `delivery: "bot"` now. */
  canUseBot: z.boolean().default(false),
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
    groups: z.array(promotionGroupChoiceSchema).min(1).max(MAX_CONFIRMED_GROUPS),
    /** With credits on: the reviewer's price of every "other" target, in hundredths. Ignored with credits off. */
    otherPrices: z
      .array(z.object({ targetIndex: z.number().int().nonnegative(), amount: credits }))
      .max(MAX_PROMOTION_TARGETS)
      .default([]),
  }),
  z.object({ ...promotionBase, action: z.literal("reject"), reason }),
  z.object({
    ...promotionBase,
    action: z.literal("schedule"),
    at: promotionInstant,
    /** `bot`: the bot posts in the confirmed Telegram groups at `at` (`association-promotions-bot`). Otherwise `manual`. */
    delivery: promotionDeliveryMode.optional(),
  }),
  /** The bot tries these `failed` groups again, now. */
  z.object({
    ...promotionBase,
    action: z.literal("retryDelivery"),
    telegramIds: z.array(z.number().int()).min(1).max(MAX_CONFIRMED_GROUPS),
  }),
  /** What a reviewer found in an `unknown` group. */
  z.object({
    ...promotionBase,
    action: z.literal("settleDelivery"),
    telegramId: z.number().int(),
    posted: z.boolean(),
    /** The message's link, when it was posted and has one. */
    url: httpUrl.nullable().optional(),
  }),
  z.object({
    ...promotionBase,
    action: z.literal("markPublished"),
    at: promotionInstant,
    /** One per confirmed group; the ones the bot posted in can be left out, and keep the bot's link. */
    links: z
      .array(z.object({ resolutionIndex: z.number().int().nonnegative(), url: httpUrl.nullable() }))
      .max(MAX_CONFIRMED_GROUPS),
    /** By `resolutionIndex`: groups the bot did not post in, and nobody will. They leave the publication and are free. */
    notPosted: z.array(z.number().int().nonnegative()).max(MAX_CONFIRMED_GROUPS).optional(),
  }),
])
/** Before approving or scheduling: the conflicts the 15-day rule would refuse, changing nothing. */
export const promotionCheckGroupsSchema = z.object({
  promotionId: commandUuid,
  groups: z.array(promotionGroupChoiceSchema).max(MAX_CONFIRMED_GROUPS),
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
export const promotionCheckResultSchema = z.object({
  conflicts: z.array(promotionConflictSchema),
  /** The same for WhatsApp groups, apart: a client that reads only `conflicts` finds a Telegram group in each. */
  whatsappConflicts: z
    .array(promotionConflictSchema.omit({ telegramId: true }).extend({ whatsappId: z.number().int() }))
    .default([]),
})
/** Telegram and WhatsApp groups a representative may choose for this association's promotions. */
export const promotionTargetGroupSearchSchema = z.object({
  associationId: commandUuid,
  query: storedText(z.string().trim().min(2).max(100)),
})
/** Never hidden ones, and without their link: labels say what a group is about. */
export const promotionTargetGroupListSchema = z.array(
  promotionTargetGroupSchema.extend({ labels: z.array(z.string()).default([]) })
)
/** When the chosen groups are free for a promotion (the 15-day rule), at or after `at`. */
export const promotionFreeDateInputSchema = z.object({
  associationId: commandUuid,
  groups: z.array(z.object(promotionGroupRef)).min(1).max(MAX_PROMOTION_GROUPS),
  at: promotionInstant,
})
/** Without who holds a group: another association's request is not public. */
export const promotionFreeDateSchema = z.object({
  /** The first time all of them are free. */
  at: z.string(),
  groups: z.array(z.object({ ...promotionGroupRef, freeAt: z.string() })),
})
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
export const promotionExamSchema = z.object({
  examCode: z.string(),
  nameIt: z.string(),
  nameEn: z.string(),
  /** The courses whose tracks list the exam this year, for the course discount's estimate. */
  courses: z.array(z.number().int()).default([]),
})
export const promotionExamListSchema = z.array(promotionExamSchema)
export type PromotionStatus = z.infer<typeof promotionStatus>
export type PromotionPlatform = z.infer<typeof promotionPlatform>
export type PromotionTargetGroup = z.infer<typeof promotionTargetGroupSchema>
/** As stored: requests saved before groups could be chosen have no `groups`. */
export type PromotionTarget = z.input<typeof promotionTargetSchema>
export type PromotionContent = Omit<z.infer<typeof promotionContentSchema>, "targets"> & { targets: PromotionTarget[] }
export type PromotionGroupChoice = z.infer<typeof promotionGroupChoiceSchema>
export type PromotionTransition = z.infer<typeof promotionTransitionSchema>
export type PromotionDeliveryMode = z.infer<typeof promotionDeliveryMode>
export type PromotionDeliveryState = z.infer<typeof promotionDeliveryState>
export type PromotionDeliveryReason = z.infer<typeof promotionDeliveryReason>
export type PromotionPublished = z.infer<typeof promotionPublishedSchema>
export type Promotion = Omit<z.infer<typeof promotionSchema>, "content"> & { content: PromotionContent }
export type PromotionQueueFilter = z.infer<typeof promotionQueueSchema>
type ParsedPromotionCommand = z.infer<typeof promotionCommandSchema>
export type PromotionCommand =
  | Exclude<ParsedPromotionCommand, { action: "save" }>
  | (Omit<Extract<ParsedPromotionCommand, { action: "save" }>, "content"> & { content: PromotionContent })
export type PromotionConflict = z.infer<typeof promotionConflictSchema>
export type PromotionGroup = z.infer<typeof promotionGroupSchema>
export type PromotionExam = z.infer<typeof promotionExamSchema>
export type PromotionCost = z.infer<typeof promotionCostSchema>
export type CreditBucket = z.infer<typeof creditBucket>
export type CreditEntryKind = z.infer<typeof creditEntryKind>
export type CreditRules = z.infer<typeof creditRulesSchema>
export type CreditBreakdown = z.infer<typeof creditBreakdownSchema>
export type CreditEntry = z.infer<typeof creditEntrySchema>
export type CreditSanction = z.infer<typeof creditSanctionSchema>
export type CreditAccount = z.infer<typeof creditAccountSchema>
export type CreditOverview = z.infer<typeof creditOverviewSchema>
export type CreditOpenPeriodResult = z.infer<typeof creditOpenPeriodResultSchema>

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
  "handover.ongoing",
] as const
export const homeItemSchema = z.object({
  kind: z.enum(homeItemKinds),
  associationId: z.uuid(),
  associationName: z.string(),
  /** The request, event, promotion, contact or handover the item is about, when there is one. */
  targetId: z.string().nullable(),
  /** "action": someone waits on this account. "todo": unfinished work. "info": no action needed. */
  urgency: z.enum(["action", "todo", "info"]),
  /** When it matters: an event's start, a promotion's publication, or when a request or handover was opened. */
  at: z.string().nullable(),
})
const homeCount = z.number().int().nonnegative()
export const homeSchema = z.object({
  /** By urgency, then `at` (undated last), then the association's name. */
  items: z.array(homeItemSchema),
  /** How long the approvers' queues are. Null for everyone else; a counter is there only for who reviews its queue. */
  counters: z
    .object({
      /** Profile proposals to review (`associations:review`, as the next four). */
      profiles: homeCount.optional(),
      registrations: homeCount.optional(),
      /** Access and representative requests waiting for the Direttivo, not for a responsible or an invited person. */
      access: homeCount.optional(),
      events: homeCount.optional(),
      /** Associations with a handover in progress. */
      handovers: homeCount.optional(),
      /** Promotion requests waiting for a decision (`associations:promotions:review`, as the next two). */
      promotions: homeCount.optional(),
      /** Approved, not yet scheduled. */
      promotionsToSchedule: homeCount.optional(),
      /** Scheduled, and past their time without being marked published. */
      promotionsOverdue: homeCount.optional(),
      /** With a group the bot did not post in, or may have: to try again or to look at. */
      promotionsToCheck: homeCount.optional(),
    })
    .nullable(),
})
export type HomeItemKind = (typeof homeItemKinds)[number]
export type HomeItem = z.infer<typeof homeItemSchema>
export type Home = z.infer<typeof homeSchema>
