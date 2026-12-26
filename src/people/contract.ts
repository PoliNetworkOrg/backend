import { z } from "zod"
import { accountSocioSchema } from "@/soci/contract"

/**
 * Wire contract of the admin dashboard's People area (PoliNetworkOrg/admin).
 * The admin parses responses against these shapes. Keep input/output changes coordinated with that repository.
 */

/**
 * The teams People knows. A team can only be assigned once PoliNetwork Auth binds a role to it
 * (`team:<id>:member` / `team:<id>:lead`); see `TeamSummary.assignable`.
 */
export const TEAM_IDS = ["it", "hr", "design", "events"] as const

export const teamIdSchema = z.enum(TEAM_IDS)

const amount = z.int().nonnegative()
/** The volunteers: people with a current role, as {@link personRowSchema} lists them. */
export const peopleCountsSchema = z.object({
  volunteers: amount,
  /** Those of them in at least one team. */
  inTeams: amount,
  /** People in each team, in the order of {@link TEAM_IDS}. Someone in two teams counts in both. */
  teams: z.array(z.object({ team: teamIdSchema, people: amount })),
})
export type PeopleCounts = z.infer<typeof peopleCountsSchema>
export type TeamId = z.infer<typeof teamIdSchema>

const personRefSchema = z.object({ id: z.string(), name: z.string() })
export type PersonRef = z.infer<typeof personRefSchema>

/**
 * Why a People call failed, in `error.data.reason` next to a message that says what happened and what to do. The
 * dashboard and the MCP map the code to their own copy; the message is the backend's default wording.
 */
export const PEOPLE_REASONS = [
  // Invites
  "invite_invalid",
  "invite_expired",
  "invite_used",
  "invite_replaced",
  "invite_revoked",
  "invite_not_open",
  "invite_open",
  "no_contact_email",
  // Linking
  "record_linked",
  "account_linked",
  "record_not_linked",
  "record_not_flagged",
  "account_not_found",
  "self_link",
  // Access
  "missing_permission",
  "not_linked_to_record",
  "not_team_lead",
  "no_readable_teams",
  "not_current_capo",
  // Records
  "person_not_found",
  "possible_duplicate",
  "id_space_exhausted",
  "course_invalid",
  "course_retired",
  "seat_invalid",
  "team_field_invalid",
  "start_in_future",
  // Assignments
  "already_admin",
  "not_admin",
  "end_capo_first",
  "admin_first",
  "already_capo",
  "not_capo",
  "capo_invalid",
  "already_in_team",
  "not_in_team",
  "lead_taken",
  // PoliNetwork Auth
  "auth_unavailable",
  "auth_not_configured",
  "auth_changed",
  "auth_pending",
  "auth_refused",
  "role_ambiguous",
  "role_unbound",
  "role_change_forbidden",
  "assignment_not_found",
  "not_awaiting_approval",
  "not_pending",
  "batch_not_found",
  // Deleting and merging records
  "record_was_linked",
  "role_was_sent",
  "mail_sending",
  "records_both_linked",
] as const
export const peopleReasonSchema = z.enum(PEOPLE_REASONS)
export type PeopleReason = z.infer<typeof peopleReasonSchema>

export const ASSIGNMENT_KINDS = ["admin", "capo", "team"] as const
export const TEAM_ROLES = ["member", "lead"] as const
/**
 * Where an assignment stands with PoliNetwork Auth:
 * - `pending`: the record is not linked to a login account, so Auth knows nothing of it yet;
 * - `sent`: the change was sent to Auth, which has not confirmed it yet;
 * - `needs_approval`: a role that waited for the account to be linked, which whoever gave it can no longer give
 *   (or Auth refused at linking): it stays current, but Auth doesn't hold it until someone who may approves it;
 * - `applied`: Auth holds it (or, for an ending, no longer holds it);
 * - `refused`: Auth refused the change; `refusal` says why.
 */
export const ASSIGNMENT_STATUSES = ["pending", "sent", "needs_approval", "applied", "refused"] as const

export const teamFieldsSchema = z.record(z.string(), z.union([z.string(), z.array(z.string())]))
/** The team-specific fields a dashboard write may send: a handful of short keys and values. */
const teamFieldsInput = z
  .record(z.string().min(1).max(40), z.union([z.string().trim().max(200), z.array(z.string().trim().max(60)).max(20)]))
  .refine((fields) => Object.keys(fields).length <= 10, "Too many fields.")

/** Group Admin, Capo Admin, or member or Lead of a team. */
export const assignmentSchema = z.object({
  id: z.string(),
  kind: z.enum(ASSIGNMENT_KINDS),
  /** Set for `team`. */
  team: teamIdSchema.nullable(),
  /** Set for `team`. */
  teamRole: z.enum(TEAM_ROLES).nullable(),
  /** Set for `capo`, e.g. "Ingegneria Informatica". */
  capoScope: z.string().nullable(),
  /** Set for `admin`: the Capo Admin this admin answers to. */
  capoOfReference: personRefSchema.nullable(),
  /** Team-specific fields, for `team`. */
  fields: teamFieldsSchema,
  since: z.string(),
  /** `null` while current. */
  endedOn: z.string().nullable(),
  endReason: z.string().nullable(),
  /** The account that made the assignment, or `auth` when it was made by hand in PoliNetwork Auth. */
  assignedBy: z.string(),
  /** Whether `status` is about starting or ending it. */
  change: z.enum(["start", "end"]),
  status: z.enum(ASSIGNMENT_STATUSES),
  /** Why PoliNetwork Auth refused the change, when `status` is `refused`, or why it needs approval. */
  refusal: z.string().nullable(),
})
export type Assignment = z.infer<typeof assignmentSchema>

export const INVITE_MAIL_STATUSES = ["pending", "sending", "sent", "failed"] as const
/**
 * Where an invite's email stands. `pending` also while it waits to be tried again after a transient failure (Graph's
 * throttling, a server error, a timeout), with that failure in `error`; the outbox tries up to 5 times in an hour.
 * `failed`: the outbox won't retry, with the reason in `error` (an address Graph refuses, the sender's mailbox refused,
 * 5 transient failures in a row, or an unknown outcome after interruption). If the outcome is unknown, check the
 * mailbox before resending. Correct the contact email if needed; sending the invite again creates a new link. `sent`
 * means Graph accepted it: a recipient's server that rejects it later sends a bounce to the sender's mailbox, which
 * People doesn't read.
 */
export const inviteMailSchema = z.object({
  status: z.enum(INVITE_MAIL_STATUSES),
  error: z.string().nullable(),
  /** The last attempt to send it (ISO timestamp), or null before the first. */
  attemptedAt: z.string().nullable(),
})
export type InviteMail = z.infer<typeof inviteMailSchema>

export const accountSchema = z.discriminatedUnion("status", [
  /** Also when the last invite expired: `linking.invites` lists it. */
  z.object({ status: z.literal("none") }),
  z.object({
    status: z.literal("invite"),
    email: z.string(),
    sentOn: z.string(),
    expiresOn: z.string(),
    sentBy: z.string(),
    mail: inviteMailSchema,
  }),
  z.object({
    status: z.literal("linked"),
    sub: z.string(),
    /** `auth` for a record People created for a role given by hand in PoliNetwork Auth. */
    method: z.enum(["invite", "manual", "auth"]),
    linkedOn: z.string().nullable(),
    /** Who linked it: the invitee for an invite, `auth` for a record created from Auth. */
    linkedBy: z.string().nullable(),
  }),
])
export type Account = z.infer<typeof accountSchema>

/** Where a person studies or works from. `external`: not a Politecnico student. */
export const CAMPUS_IDS = ["leonardo", "bovisa", "lecco", "cremona", "mantova", "piacenza", "external"] as const
export const campusSchema = z.enum(CAMPUS_IDS)
export type CampusId = z.infer<typeof campusSchema>
export const CAMPUSES = {
  leonardo: "Leonardo",
  bovisa: "Bovisa",
  lecco: "Lecco",
  cremona: "Cremona",
  mantova: "Mantova",
  piacenza: "Piacenza",
  external: "Esterno",
} satisfies Record<CampusId, string>

/** Politecnico's four schools. Every course belongs to exactly one: the one its official manifesto page names. */
export const SCHOOL_IDS = ["auic", "icat", "3i", "design"] as const
export const schoolIdSchema = z.enum(SCHOOL_IDS)
export type SchoolId = z.infer<typeof schoolIdSchema>
export const SCHOOLS = {
  auic: { short: "AUIC", name: "Architettura Urbanistica Ingegneria delle Costruzioni" },
  icat: { short: "ICAT", name: "Ingegneria Civile, Ambientale e Territoriale" },
  "3i": { short: "3I", name: "Ingegneria Industriale e dell'Informazione" },
  design: { short: "Design", name: "Design" },
} satisfies Record<SchoolId, { short: string; name: string }>

export const COURSE_LEVELS = ["bachelor", "master", "single-cycle"] as const

/**
 * Student representative seats. Which CCS and which school are never stored: a CCS seat is on the council of the
 * person's own course, a school seat (Giunta di Scuola included) is in their course's school.
 */
export const REPRESENTATIVE_ROLES = ["ccs", "school", "senate", "board", "other"] as const
export const representativeRoleSchema = z.enum(REPRESENTATIVE_ROLES)
export type RepresentativeRole = z.infer<typeof representativeRoleSchema>

/** A Politecnico degree course, from the official manifesti. `code` is Polimi's own course code (`k_corso_la`). */
export const courseSchema = z.object({
  code: z.number().int(),
  name: z.string(),
  level: z.enum(COURSE_LEVELS),
  school: schoolIdSchema,
  /**
   * The regulation it runs under: "96/23" for the current courses, "270" for the older ones, kept until their students
   * finish. The same degree can be listed under both, with different codes.
   */
  regulation: z.string(),
  /** As Polimi names them, e.g. "Milano Leonardo", "Cremona". */
  campuses: z.array(z.string()),
  /** As the manifesto lists them, e.g. ["Italiano"], ["Inglese"]. */
  languages: z.array(z.string()),
  /** `false` once a yearly update no longer lists it (kept: records may point to it). */
  active: z.boolean(),
})
export type Course = z.infer<typeof courseSchema>

/**
 * The Telegram account a person linked to their PoliNetwork Auth account, through Telegram's own sign-in. `null` for a
 * record not linked to an account, and for an account without Telegram linked. Also `null` for an account that holds no
 * People role and no permission in Auth yet (e.g. its roles wait for approval), whose Telegram People can't read.
 */
export const telegramSchema = z
  .object({
    /** Telegram's user ID. Without a username, `tg://user?id=<id>` opens the chat in Telegram's apps. */
    id: z.string(),
    /**
     * The current username, without `@`: the bot's own record of the user, which it keeps current. For a user the bot
     * never saw, or whose record was deleted after a year unseen, the one Auth saw when the account was linked, which only
     * accounts holding a People role carry. `null` when there is none.
     */
    username: z.string().nullable(),
  })
  .nullable()
export type Telegram = z.infer<typeof telegramSchema>

/** One row of the People lists: everything but notes, activity and audit fields. */
export const personRowSchema = z.object({
  id: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  /** Only for sending invites, never to match accounts. `null` without contact rights. */
  contactEmail: z.string().nullable(),
  /** `null` without contact rights. */
  phone: z.string().nullable(),
  /** The Telegram account linked to the record's login account. */
  telegram: telegramSchema,
  /** `none` without `people:read`, except on one's own record. */
  account: accountSchema,
  assignments: z.array(assignmentSchema),
  /** The person's course, `null` when unknown or not a student. */
  course: courseSchema.nullable(),
  campus: campusSchema.nullable(),
  /**
   * Why HR should look at the record, e.g. its account was merged into the account of another record in PoliNetwork
   * Auth; `null` when nothing is needed, and without `people:read`.
   */
  needsAttention: z.string().nullable(),
  /**
   * The member number of the socio whose PoliNetwork APS account is the record's linked account (see
   * {@link personDetailSchema}'s `socio`), active or not; `null` when there is none. Only in `persons.list` and
   * `admins.list`, and only for viewers with `soci:read`: absent otherwise, and when the register can't be read.
   */
  socioNumber: z.number().nullable().optional(),
})

export const activitySchema = z.object({ actor: z.string(), text: z.string(), at: z.string() })

export const personRecordSchema = personRowSchema.extend({
  /** `null` without `people:read`. */
  notes: z.string().nullable(),
  /** Newest first; empty without `people:read`. */
  activity: z.array(activitySchema),
  /** Other student associations or lists, by name. Empty without `people:read`. */
  otherAssociations: z.array(z.string()),
  /** Empty when not a representative, and without `people:read`. */
  representativeRoles: z.array(representativeRoleSchema),
  /** The seat, when `representativeRoles` has `other` (e.g. "Comitato Sportivo"); `null` otherwise and without `people:read`. */
  representativeOther: z.string().nullable(),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedBy: z.string(),
  updatedAt: z.string(),
})

/**
 * The PoliNetwork Auth account linked to a record. `microsoft365Linked` is true when the account has PoliNetwork APS (the
 * association's Microsoft 365) linked, which is how People finds the person's socio record: a socio who signed in with
 * another account shows as not linked until they link PoliNetwork APS to it. Auth's access snapshot only lists accounts
 * holding a backend permission, so an account without one, e.g. whose roles wait for approval, shows as not linked too.
 */
export const identitySchema = z.object({
  /** From PoliNetwork Auth; `null` when Auth doesn't list the account, or can't be reached. */
  name: z.string().nullable(),
  /** Their PoliNetwork address when they linked it, otherwise their sign-in address; `null` like `name`. */
  email: z.string().nullable(),
  /**
   * True for a name from the association's directory (PoliNetwork APS), false for a self-declared one. Absent when
   * PoliNetwork Auth doesn't say.
   */
  nameVerified: z.boolean().optional(),
  /** The Telegram account linked to it, as the record's `telegram`. */
  telegram: telegramSchema,
  microsoft365Linked: z.boolean(),
})
export type Identity = z.infer<typeof identitySchema>

/** `persons.get`: a record, with the account it is linked to and, for viewers with `soci:read`, the socio record. */
export const personDetailSchema = personRecordSchema.extend({
  /** `null` for a record not linked to an account. */
  identity: identitySchema.nullable(),
  /**
   * The Libro Soci entry of the linked account's PoliNetwork APS account, found through its Microsoft 365 object ID;
   * `null` when there is none (see `identity.microsoft365Linked`). Only for viewers with `soci:read`: absent otherwise,
   * so that its absence says nothing. Also absent when the register can't be read right now.
   */
  socio: accountSocioSchema.nullable().optional(),
  /**
   * Whether `persons.delete` would delete the record: only one that was never linked to an account and none of whose
   * roles was ever sent to PoliNetwork Auth. When it wouldn't, `reason` and `message` say why and what to do instead.
   * The caller still needs `people:delete`.
   */
  deletion: z.object({
    allowed: z.boolean(),
    reason: peopleReasonSchema.nullable(),
    message: z.string().nullable(),
  }),
})
export type PersonDetail = z.infer<typeof personDetailSchema>
export type Deletion = PersonDetail["deletion"]

/**
 * The People record of a socio, on their page in Soci (`soci.members.get`): the one linked to the account whose
 * PoliNetwork APS account is the socio's. Only for viewers with `people:read`.
 */
export const volunteerSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Their current roles in People, including those Auth hasn't confirmed yet. */
  roles: z.array(
    z.object({
      kind: z.enum(ASSIGNMENT_KINDS),
      team: teamIdSchema.nullable(),
      teamRole: z.enum(TEAM_ROLES).nullable(),
      capoScope: z.string().nullable(),
    })
  ),
})
export type Volunteer = z.infer<typeof volunteerSchema>

export type PersonRow = z.infer<typeof personRowSchema>
export type PersonRecord = z.infer<typeof personRecordSchema>
export type Activity = z.infer<typeof activitySchema>
export type TeamFields = z.infer<typeof teamFieldsSchema>

export const adminSummarySchema = z.object({
  person: personRowSchema,
  /** The current admin assignment. */
  admin: assignmentSchema,
  /** The current Capo Admin assignment, when they are also one. */
  capo: assignmentSchema.nullable(),
})
export type AdminSummary = z.infer<typeof adminSummarySchema>

export const capoSummarySchema = z.object({
  person: personRowSchema,
  capo: assignmentSchema,
  /** Current admins who have them as Capo Admin of reference. */
  admins: z.array(personRefSchema),
})
export type CapoSummary = z.infer<typeof capoSummarySchema>

export const teamSummarySchema = z.object({
  id: teamIdSchema,
  name: z.string(),
  /** Whether PoliNetwork Auth binds a role to this team. Without one, nobody can be added. */
  assignable: z.object({ member: z.boolean(), lead: z.boolean() }),
  lead: personRefSchema.nullable(),
  members: z.array(personRowSchema),
})
export type TeamSummary = z.infer<typeof teamSummarySchema>

/**
 * The last invite of a record not linked yet, unless it was withdrawn or replaced: `open` until it expires, then
 * `expired`, so that it can be sent again, or withdrawn to take it off the list.
 */
export const inviteSchema = z.object({
  personId: z.string(),
  name: z.string(),
  email: z.string(),
  sentOn: z.string(),
  expiresOn: z.string(),
  sentBy: z.string(),
  status: z.enum(["open", "expired"]),
  mail: inviteMailSchema,
})
export type Invite = z.infer<typeof inviteSchema>

/** A link made in the last 30 days, so a mistake (or a forwarded invite) is easy to spot and undo. */
export const recentLinkSchema = z.object({
  person: personRefSchema,
  sub: z.string(),
  /** The account's directory email, when the IdP lists it. */
  email: z.string().nullable(),
  method: z.enum(["invite", "manual", "auth"]),
  linkedOn: z.string(),
  linkedBy: z.string().nullable(),
})
export type RecentLink = z.infer<typeof recentLinkSchema>

/** A record flagged for HR, e.g. unlinked because its account was merged into the account of another record. */
export const attentionSchema = z.object({ person: personRefSchema, reason: z.string() })
export type Attention = z.infer<typeof attentionSchema>

/** What the invite landing page shows before the signed-in account confirms. */
export const invitePreviewSchema = z.object({
  personId: z.string(),
  name: z.string(),
  /** Rome date (YYYY-MM-DD) */
  expiresOn: z.string(),
  /** The signed-in account: the record it is already linked to, if another one, so the page warns before linking. */
  account: z.object({ linkedTo: personRefSchema.nullable() }),
})
export type InvitePreview = z.infer<typeof invitePreviewSchema>

export const accountMatchSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  linkedTo: personRefSchema.nullable(),
})
export type AccountMatch = z.infer<typeof accountMatchSchema>

export const capoAreaSchema = z.object({
  scope: z.string(),
  admins: z.array(personRowSchema),
})
export type CapoArea = z.infer<typeof capoAreaSchema>

export const myRolesSchema = z.object({
  /** The Capo Admin scope, when the signed-in person is one. */
  capoScope: z.string().nullable(),
  /** Teams the signed-in person leads. */
  leads: z.array(teamIdSchema),
})
export type MyRoles = z.infer<typeof myRolesSchema>

const contactSchema = z.object({
  role: z.enum(["capo", "lead", "hr"]),
  name: z.string(),
  telegram: telegramSchema,
  team: teamIdSchema.nullable(),
})

/** What the signed-in account has set up, for My area's checklist, whether or not it has a People record. */
export const myIdentitySchema = z.object({
  /** A Telegram account is linked to it in PoliNetwork Auth. */
  telegramLinked: z.boolean(),
  /** PoliNetwork APS is linked to it (see {@link identitySchema}). */
  microsoft365Linked: z.boolean(),
  /**
   * That PoliNetwork APS account has an entry in the Libro Soci, active or not: `soci.me.get` answers. `null` when the
   * register can't be read right now.
   */
  socio: z.boolean().nullable(),
})
export type MyIdentity = z.infer<typeof myIdentitySchema>

/**
 * What the signed-in account chose on My area's setup checklist, kept per account (`people_checklists`), whether or not
 * it has a People record. All false and `null` until it chooses anything.
 */
export const myChecklistSchema = z.object({
  /** "Not a socio": hides the PoliNetwork APS item. */
  notSocio: z.boolean(),
  /** The passkey item is dismissed: the dashboard can't see passkeys, so it has no other way to end. */
  passkeyDismissed: z.boolean(),
  /** When the dashboard first found every item that applies done (ISO timestamp), so it can hide the card later. */
  doneSince: z.string().nullable(),
})
export type MyChecklist = z.infer<typeof myChecklistSchema>

/** Changes only the fields given. `done: true` sets `doneSince` once, keeping the first time; `false` clears it. */
export const updateMyChecklistInputSchema = z
  .object({ notSocio: z.boolean(), passkeyDismissed: z.boolean(), done: z.boolean() })
  .partial()
  .refine((input) => Object.values(input).some((value) => value !== undefined), "Give at least one field.")
export type UpdateMyChecklistInput = z.infer<typeof updateMyChecklistInputSchema>

export const myAreaSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("linked"),
    identity: myIdentitySchema,
    checklist: myChecklistSchema,
    person: personRecordSchema,
    contacts: z.array(contactSchema),
    roster: z
      .object({
        team: teamIdSchema,
        members: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            role: z.enum(TEAM_ROLES),
            telegram: telegramSchema,
          })
        ),
      })
      .nullable(),
  }),
  z.object({ state: z.literal("none"), identity: myIdentitySchema, checklist: myChecklistSchema }),
])
export type MyArea = z.infer<typeof myAreaSchema>

/** The team-specific fields, in display order. */
export type TeamField = { key: string; label: string; kind: "text" | "multi"; mono?: boolean; options?: string[] }

export const TEAMS = {
  it: {
    name: "IT",
    fields: [
      { key: "github", label: "GitHub", kind: "text", mono: true },
      { key: "areas", label: "Areas", kind: "multi", options: ["Frontend", "Backend", "Bot", "Infrastructure"] },
    ],
  },
  hr: {
    name: "HR",
    fields: [
      { key: "focus", label: "Focus", kind: "multi", options: ["Recruiting", "Onboarding", "Census", "Wellbeing"] },
    ],
  },
  design: {
    name: "Design & Marketing",
    fields: [
      {
        key: "tools",
        label: "Tools",
        kind: "multi",
        options: ["Figma", "Illustrator", "Photoshop", "After Effects", "InDesign", "Premiere"],
      },
      { key: "portfolio", label: "Portfolio", kind: "text" },
    ],
  },
  events: {
    name: "Events & Partnerships",
    fields: [
      {
        key: "focus",
        label: "Focus",
        kind: "multi",
        options: ["Partnerships", "Logistics", "Sponsorships", "Communication"],
      },
    ],
  },
} satisfies Record<TeamId, { name: string; fields: TeamField[] }>

// Inputs. The server functions validate with these, and the fake and real APIs take the parsed values.

export const personIdSchema = z.string().regex(/^P-\d{4}$/)
const dateSchema = z.iso.date()
const opaqueIdSchema = z.string().min(1).max(128)
const reasonSchema = z.string().trim().min(1).max(500)
/** Starts the reason an unlink sends Auth, which takes at most 500 characters; the record's history keeps the rest. */
export const UNLINK_REASON = "Unlinked from People: "
const capoScopeSchema = z.string().trim().min(1).max(120)

/** The most other associations a record keeps. */
export const MAX_ASSOCIATIONS = 10
/** Keeps the first spelling of each name, ignoring case. */
const uniqueNames = (names: string[]) =>
  names.filter((name, i) => names.findIndex((other) => other.toLowerCase() === name.toLowerCase()) === i)

/**
 * A record's name, contacts and profile. The profile fields are optional: omitted, they are empty on a new record and
 * unchanged on an update, so a dashboard that predates them never erases them.
 */
export const personInputSchema = z.object({
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  /** Empty when unknown. */
  contactEmail: z.union([z.literal(""), z.email().max(254)]),
  /** Empty when unknown. */
  phone: z.string().trim().max(40),
  /** A course from `people.courses.list`; setting one needs it to be active. */
  courseCode: z.number().int().positive().nullable().optional(),
  campus: campusSchema.nullable().optional(),
  /** Trimmed, 1–100 characters each, at most 10; a second spelling of a name, ignoring case, is dropped. */
  otherAssociations: z.array(z.string().trim().min(1).max(100)).max(MAX_ASSOCIATIONS).transform(uniqueNames).optional(),
  /** `ccs` and `school` need a course. Duplicates are dropped. */
  representativeRoles: z
    .array(representativeRoleSchema)
    .max(5)
    .transform((roles) => [...new Set(roles)])
    .optional(),
  /** Required with `other`, and only with it. */
  representativeOther: z.string().trim().max(100).nullable().optional(),
})
/** The rules the input alone can check; the service checks them again on the record as it will be saved. */
function checkProfile(input: z.output<typeof personInputSchema>, ctx: z.RefinementCtx) {
  const { representativeRoles: roles, representativeOther: other } = input
  if (roles === undefined || other === undefined) return
  if (roles.includes("other") && !other)
    ctx.addIssue({ code: "custom", path: ["representativeOther"], message: "Name the other seat." })
  if (!roles.includes("other") && other)
    ctx.addIssue({ code: "custom", path: ["representativeOther"], message: "Only an Other seat takes a name." })
}
export const createPersonInputSchema = personInputSchema.superRefine(checkProfile)
export const updatePersonInputSchema = personInputSchema.extend({ id: personIdSchema }).superRefine(checkProfile)
export const setNoteInputSchema = z.object({ id: personIdSchema, note: z.string().trim().max(2000) })

export const assignAdminInputSchema = z.object({
  personId: personIdSchema,
  since: dateSchema,
  capoId: personIdSchema.nullable(),
})
export const endAssignmentInputSchema = z.object({ personId: personIdSchema, reason: reasonSchema })
export const capoRefInputSchema = z.object({ personId: personIdSchema, capoId: personIdSchema.nullable() })
export const appointCapoInputSchema = z.object({ personId: personIdSchema, since: dateSchema, scope: capoScopeSchema })
export const capoScopeInputSchema = z.object({ personId: personIdSchema, scope: capoScopeSchema })

export const addTeamMemberInputSchema = z.object({
  teamId: teamIdSchema,
  personId: personIdSchema,
  role: z.enum(TEAM_ROLES),
  since: dateSchema,
  fields: teamFieldsInput,
})
export const teamCandidatesInputSchema = z.object({ teamId: teamIdSchema })
export const teamCandidateSchema = z.object({ id: z.string(), name: z.string() })
export type TeamCandidate = z.infer<typeof teamCandidateSchema>
export const teamFieldsInputSchema = z.object({
  teamId: teamIdSchema,
  personId: personIdSchema,
  fields: teamFieldsInput,
})
export const endTeamInputSchema = z.object({
  teamId: teamIdSchema,
  personId: personIdSchema,
  reason: reasonSchema,
})

export const personRefInputSchema = z.object({ personId: personIdSchema })
/**
 * What `persons.list` and `admins.list` keep, all optional. `telegram` filters on the row's `telegram`: `"not_linked"`
 * keeps the rows where it is `null`, e.g. to remind them to link Telegram. That includes records not linked to an
 * account, and accounts that hold no People role and no permission in Auth yet, whose Telegram People can't read.
 */
export const listFilterSchema = z.object({ telegram: z.enum(["linked", "not_linked"]).optional() }).optional()

/** At most this many rows in one bulk call. */
export const BULK_MAX = 500
/** `dryRun` runs every check and returns the same rows without changing anything. */
const dryRunSchema = z.boolean().default(false)
const personIdsSchema = z
  .array(personIdSchema)
  .min(1)
  .max(BULK_MAX)
  .refine((ids) => new Set(ids).size === ids.length, "List each person once.")

/**
 * New records, each created or refused on its own. One that looks like an existing record, or like an earlier row (the
 * same contact email, or the same first and last name), is skipped as `possible_duplicate` unless `allowDuplicates`
 * lists its index.
 */
export const createPeopleInputSchema = z.object({
  people: z.array(createPersonInputSchema).min(1).max(BULK_MAX),
  allowDuplicates: z
    .array(
      z
        .number()
        .int()
        .min(0)
        .max(BULK_MAX - 1)
    )
    .max(BULK_MAX)
    .default([]),
  dryRun: dryRunSchema,
})
/** Makes each person an admin from `since`, as `admins.assign` does, with the same Capo Admin of reference (or none). */
export const assignAdminsInputSchema = z.object({
  personIds: personIdsSchema,
  since: dateSchema,
  capoId: personIdSchema.nullable().default(null),
  dryRun: dryRunSchema,
})
/** Adds each person to the team from `since`, as `teams.addMember` does. */
export const addTeamMembersInputSchema = z.object({
  teamId: teamIdSchema,
  since: dateSchema,
  members: z
    .array(z.object({ personId: personIdSchema, role: z.enum(TEAM_ROLES), fields: teamFieldsInput.default({}) }))
    .min(1)
    .max(BULK_MAX)
    .refine((members) => new Set(members.map((m) => m.personId)).size === members.length, "List each person once."),
  dryRun: dryRunSchema,
})
/** For `linking.sendInvites` and `linking.revokeInvites`. */
export const personIdsInputSchema = z.object({ personIds: personIdsSchema, dryRun: dryRunSchema })
export type CreatePeopleInput = z.infer<typeof createPeopleInputSchema>
export type AssignAdminsInput = z.infer<typeof assignAdminsInputSchema>
export type AddTeamMembersInput = z.infer<typeof addTeamMembersInputSchema>
export type PersonIdsInput = z.infer<typeof personIdsInputSchema>
export type ListFilter = z.infer<typeof listFilterSchema>

const bulkStatusSchema = z.enum(["done", "skipped", "failed"])
/**
 * One row of a bulk call on people, in input order: `done`, `skipped` for an expected no-op (already an admin, already
 * linked, an invite already open, a likely duplicate), or `failed` when a check refused it, with the reason code and a
 * message that says what to do. `personId` is the record the row is about: the one created, or the existing record a
 * new one looks like; null when there is none (a dry run creates none).
 */
export const personBulkRowSchema = z.object({
  index: z.number().int(),
  personId: z.string().nullable(),
  status: bulkStatusSchema,
  reason: peopleReasonSchema.optional(),
  message: z.string(),
})
export type PersonBulkRow = z.infer<typeof personBulkRowSchema>
/** The rows, and about how long until the outbox has sent this call's invites. */
export const sentInvitesSchema = z.object({
  rows: z.array(personBulkRowSchema),
  /** The emails this call queued (or, in a dry run, would queue): one per `done` row. */
  queuedEmails: z.number().int(),
  /** At most about how long until the last of them is sent; 0 when it queued none. */
  estimatedSeconds: z.number().int(),
})
export type SentInvites = z.infer<typeof sentInvitesSchema>

/**
 * The rows of a bulk role change, and the batch that tells how Auth answers its changes on linked records. The call
 * sends them to Auth for a while (rows then say whether Auth gave the role), and leaves the rest to the outbox: their
 * rows say Auth hasn't answered yet, and `batches.get` shows them as it does. `batchId` is null when the call sent no
 * change to Auth (records not linked yet, or a dry run).
 */
export const roleBatchSchema = z.object({ batchId: z.string().nullable(), rows: z.array(personBulkRowSchema) })
export type RoleBatch = z.infer<typeof roleBatchSchema>
export const batchInputSchema = z.object({ batchId: z.uuid() })
export type BatchInput = z.infer<typeof batchInputSchema>
/** One role change of a batch: `waiting` while Auth hasn't answered it, then `done` or `failed`. */
export const batchRowSchema = z.object({
  personId: z.string(),
  status: z.enum(["waiting", "done", "failed"]),
  reason: peopleReasonSchema.optional(),
  message: z.string(),
})
export type BatchRow = z.infer<typeof batchRowSchema>
export const batchStatusSchema = z.object({ batchId: z.string(), rows: z.array(batchRowSchema) })
export type BatchStatus = z.infer<typeof batchStatusSchema>
const assignmentIdsSchema = z
  .array(z.uuid())
  .min(1)
  .max(BULK_MAX)
  .refine((ids) => new Set(ids).size === ids.length, "List each assignment once.")
export const assignmentsInputSchema = z.object({
  assignmentIds: assignmentIdsSchema,
  dryRun: dryRunSchema,
})
export type AssignmentsInput = z.infer<typeof assignmentsInputSchema>
/**
 * One row of a bulk call, in input order: `done`, `skipped` for an expected no-op (already done), or `failed`, with
 * the reason code and a message that says what to do.
 */
export const bulkRowSchema = z.object({
  index: z.number().int(),
  assignmentId: z.string(),
  personId: z.string().nullable(),
  status: bulkStatusSchema,
  reason: peopleReasonSchema.optional(),
  message: z.string(),
})
export type BulkRow = z.infer<typeof bulkRowSchema>

/** A role waiting for someone who may give it, or one that won't pass when its record is linked. */
export const assignmentIssueSchema = z.object({
  person: personRefSchema,
  assignment: assignmentSchema,
  /** Why it waits, or why it would. */
  problem: z.string(),
})
export type AssignmentIssue = z.infer<typeof assignmentIssueSchema>

/**
 * The signed-in account's record, if it is linked to one, with where each current role stands: it tells someone
 * without access yet why (e.g. a role waiting for HR's approval). Open to any signed-in account.
 */
export const myStatusSchema = z.object({
  person: personRefSchema.nullable(),
  assignments: z.array(
    z.object({
      kind: z.enum(ASSIGNMENT_KINDS),
      team: teamIdSchema.nullable(),
      teamRole: z.enum(TEAM_ROLES).nullable(),
      since: z.string(),
      status: z.enum(ASSIGNMENT_STATUSES),
      refusal: z.string().nullable().optional(),
    })
  ),
})
export type MyStatus = z.infer<typeof myStatusSchema>
export const inviteTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
export const inviteTokenInputSchema = z.object({ token: inviteTokenSchema })
/** `persons.delete`: `dryRun` runs every check and answers the same, deleting nothing. */
export const deletePersonInputSchema = z.object({ personId: personIdSchema, dryRun: dryRunSchema })
/** `persons.merge`: `removeId` is folded into `keepId`; `dryRun` answers the same, changing nothing. */
export const mergePersonsInputSchema = z
  .object({ keepId: personIdSchema, removeId: personIdSchema, dryRun: dryRunSchema })
  .refine((input) => input.keepId !== input.removeId, "Choose two different records.")
export const unlinkAccountInputSchema = z.object({
  personId: personIdSchema,
  reason: reasonSchema.max(500 - UNLINK_REASON.length),
})
export const dismissAttentionInputSchema = z.object({ personId: personIdSchema, reason: reasonSchema })
export const searchAccountsInputSchema = z.object({ query: z.string().trim().max(120) })
export const linkAccountInputSchema = z.object({
  personId: personIdSchema,
  accountId: opaqueIdSchema,
  reason: reasonSchema,
})

export type PersonInput = z.infer<typeof personInputSchema>
export type CreatePersonInput = z.infer<typeof createPersonInputSchema>
export type UpdatePersonInput = z.infer<typeof updatePersonInputSchema>
export type SetNoteInput = z.infer<typeof setNoteInputSchema>
export type AssignAdminInput = z.infer<typeof assignAdminInputSchema>
export type EndAssignmentInput = z.infer<typeof endAssignmentInputSchema>
export type CapoRefInput = z.infer<typeof capoRefInputSchema>
export type AppointCapoInput = z.infer<typeof appointCapoInputSchema>
export type CapoScopeInput = z.infer<typeof capoScopeInputSchema>
export type AddTeamMemberInput = z.infer<typeof addTeamMemberInputSchema>
export type TeamFieldsInput = z.infer<typeof teamFieldsInputSchema>
export type TeamCandidatesInput = z.infer<typeof teamCandidatesInputSchema>
export type EndTeamInput = z.infer<typeof endTeamInputSchema>
export type SearchAccountsInput = z.infer<typeof searchAccountsInputSchema>
export type LinkAccountInput = z.infer<typeof linkAccountInputSchema>
export type UnlinkAccountInput = z.infer<typeof unlinkAccountInputSchema>
export type DeletePersonInput = z.infer<typeof deletePersonInputSchema>
export type MergePersonsInput = z.infer<typeof mergePersonsInputSchema>

/** What `persons.delete` deleted, or would delete in a dry run. */
export const deletedPersonSchema = z.object({
  person: personRefSchema,
  /** Its assignments, current and ended: all pending, never sent to PoliNetwork Auth. */
  assignments: z.number().int(),
  /** Whether it had an HR note. */
  note: z.boolean(),
  /** The entries of its history. */
  activity: z.number().int(),
  /** The open invites withdrawn first, whose links stop working. */
  invitesRevoked: z.number().int(),
})
export type DeletedPerson = z.infer<typeof deletedPersonSchema>

/** Fields of `removeId` that fill gaps in `keepId` on a merge. */
export const MERGE_FILLED_FIELDS = [
  "contactEmail",
  "phone",
  "courseCode",
  "campus",
  "otherAssociations",
  "representativeRoles",
] as const
/**
 * What `persons.merge` did, or would do in a dry run. `assignments` lists every assignment of both records as it is
 * after the merge: `kept` stays on `keep`, `moved` came from `remove`, `dropped` was a current duplicate of the
 * assignment that stays (which keeps the earlier `since`), shown as it was. Retired teams are left out, as in every
 * view, though they move too.
 */
export const mergeResultSchema = z.object({
  keep: personRefSchema,
  remove: personRefSchema,
  assignments: z.array(assignmentSchema.extend({ from: z.string(), outcome: z.enum(["kept", "moved", "dropped"]) })),
  /**
   * `remove`'s fields that filled gaps in `keep`. Other associations are added to `keep`'s, all of them: past the 10 an
   * update accepts, the next update has to trim them.
   */
  filled: z.array(z.enum(MERGE_FILLED_FIELDS)),
  /** Whether `remove`'s HR note was appended to `keep`'s. */
  noteAppended: z.boolean(),
  /** `none`: neither is linked; `kept`: `keep` was linked already; `moved`: `remove`'s link moved to `keep`. */
  link: z.enum(["none", "kept", "moved"]),
  /** `remove`'s open invites withdrawn, and `keep`'s closed by the link moving to it. */
  invitesClosed: z.number().int(),
})
export type MergeResult = z.infer<typeof mergeResultSchema>
export type DismissAttentionInput = z.infer<typeof dismissAttentionInputSchema>

export const createdSchema = z.object({ id: z.string() })

/** A team's fields in display order, typed for rendering and forms. */
export function teamFields(team: TeamId): TeamField[] {
  return TEAMS[team].fields
}
