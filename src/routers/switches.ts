import { z } from "zod"
import { userNames } from "@/audit/names"
import { audit } from "@/audit/option"
import { authorOf } from "@/idp/author"
import { dashboard } from "@/idp/policies"
import { logger } from "@/logger"
import { switches } from "@/switches"
import type { Switches, SwitchState } from "@/switches/service"
import { createTRPCRouter, policy } from "@/trpc"

/** A string, not an enum: removing a switch must not break the published contract. */
const nameSchema = z.string().min(1).max(100)

const switchSchema = z.object({
  name: z.string(),
  title: z.string(),
  description: z.string(),
  on: z.boolean(),
  default: z.boolean(),
  /** Turning it on starts deleting data: `set` then needs `confirm`. */
  deletes: z.boolean(),
  permanent: z.boolean(),
  /** "YYYY-MM-DD": when to remove the switch from the code. Null if it is permanent. */
  reviewBy: z.string().nullable(),
  reviewDue: z.boolean(),
  /** What must be true before turning it on. */
  waitsFor: z.string().nullable(),
  issue: z.string(),
  /** The last change; null while it has its default. `bySub` is null for a value set by a migration or copied from an environment variable. */
  changed: z
    .object({
      at: z.date(),
      bySub: z.string().nullable(),
      byName: z.string().nullable(),
      reason: z.string().nullable(),
    })
    .nullable(),
})

async function withNames(states: SwitchState[]): Promise<z.infer<typeof switchSchema>[]> {
  const subs = [...new Set(states.flatMap(({ change }) => change?.bySub ?? []))]
  // A name that can't be read is left out: it must not turn a change that was saved into a failed call.
  const names = await userNames(subs).catch((err) => {
    logger.warn({ err }, "[SWITCHES] cannot read who changed the switches")
    return new Map<string, string>()
  })
  return states.map(({ name, definition, on, reviewDue, change }) => ({
    name,
    title: definition.title,
    description: definition.description,
    on,
    default: definition.default,
    deletes: definition.deletes,
    permanent: definition.permanent,
    reviewBy: definition.reviewBy,
    reviewDue,
    waitsFor: definition.waitsFor,
    issue: definition.issue,
    changed: change && { ...change, byName: change.bySub === null ? null : (names.get(change.bySub) ?? null) },
  }))
}

/** The backend's switches (README.md, "Switches"). Refusals carry a `SwitchRefusal` as their reason. */
export const createSwitchesRouter = (service: Switches) =>
  createTRPCRouter({
    /** Every switch, with its stored state and its last change. */
    list: policy(dashboard("audit:read"))
      .output(z.array(switchSchema))
      .query(async () => withNames(await service.list())),

    /** How many records turning it on would delete now, and what they are; null if it deletes nothing. */
    preview: policy(dashboard("switches:manage"))
      .input(z.object({ name: nameSchema }))
      .output(z.object({ count: z.int().nonnegative(), unit: z.string() }).nullable())
      .query(({ input }) => service.preview(input.name)),

    /**
     * Turns a switch on or off. `expected` is the state the caller saw: if it is another one now, the answer is
     * `CONFLICT`. Turning on one that deletes data needs its name in `confirm`.
     */
    set: policy(dashboard("switches:manage"))
      .meta(audit.full({ fields: ["name", "on"] }))
      .input(
        z.object({
          name: nameSchema,
          on: z.boolean(),
          expected: z.boolean(),
          reason: z.string().trim().min(3).max(500),
          confirm: z.string().max(100).optional(),
        })
      )
      .output(switchSchema)
      .mutation(async ({ input, ctx }) => {
        const { title } = service.definition(input.name)
        ctx.audit.set({ target: { type: "switches.switch", id: input.name, label: title }, reason: input.reason })
        const { changed, before, state, wouldDelete } = await service.set(input, authorOf(ctx.actor).sub)
        if (changed) ctx.audit.set({ before: { on: before }, after: { on: state.on, wouldDelete } })
        else ctx.audit.skip()
        const [current] = await withNames([state])
        return current
      }),
  })

export const switchesRouter = createSwitchesRouter(switches)
