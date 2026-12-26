import { TRPCError } from "@trpc/server"
import { romeDay } from "@/utils/calendar"
import { ReasonError } from "@/utils/reason"
import { withinLimit } from "@/utils/wait"
import type { CountDeletion, Deletion } from "./deletions"
import type { SwitchDefinition, SwitchRegistry } from "./registry"

/* The switches' values: README.md, "Switches". */

/** How a value was decided: by a person, or by an environment variable while `changedBy` is null. */
export type SwitchValue = { on: boolean; reason: string | null; changedBy: string | null; changedAt: Date }
export type StoredSwitch = SwitchValue & { name: string }

export type SwitchStore = {
  /** Reads stop on the database when `signal` aborts, so that they don't pile up on its connections. */
  all(signal: AbortSignal): Promise<StoredSwitch[]>
  find(name: string, signal: AbortSignal): Promise<StoredSwitch | null>
  /**
   * Changes one switch, one caller at a time: `decide` gets the stored value and answers the new one, or null to leave
   * it. Nothing is written when it throws. Returns what is stored afterwards.
   */
  update(name: string, decide: (current: StoredSwitch | null) => SwitchValue | null): Promise<StoredSwitch | null>
}

/** Why a call was refused, in `error.data.reason`. */
export type SwitchRefusal = "unknown_switch" | "switch_changed" | "confirm_mismatch" | "count_unavailable"

const REFUSALS: Record<SwitchRefusal, { code: TRPCError["code"]; message: string }> = {
  unknown_switch: { code: "NOT_FOUND", message: "This switch does not exist" },
  switch_changed: { code: "CONFLICT", message: "This switch is no longer in the state you saw" },
  confirm_mismatch: { code: "BAD_REQUEST", message: "This switch deletes data: confirm with its name" },
  count_unavailable: { code: "SERVICE_UNAVAILABLE", message: "Cannot count what this switch would delete" },
}

function refuse(reason: SwitchRefusal): never {
  const { code, message } = REFUSALS[reason]
  throw new TRPCError({ code, message, cause: new ReasonError(reason, message) })
}

/** A switch as Admin shows it. `change` is null while it has its default. */
export type SwitchState = {
  name: string
  definition: SwitchDefinition
  on: boolean
  /** Its review date, in Rome, is today or past. */
  reviewDue: boolean
  change: { at: Date; bySub: string | null; reason: string | null } | null
}

export type SwitchChange = {
  name: string
  on: boolean
  /** The state the caller saw: if it is another one now, nothing changes. */
  expected: boolean
  reason: string
  /** The switch's name, to turn on one that deletes data. */
  confirm?: string
}

type Log = {
  info(details: object, message: string): void
  warn(details: object, message: string): void
  error(details: object, message: string): void
}

/** How often each process reads the switches again. */
export const REFRESH_MS = 5_000
/** A read, or a copy at startup, that takes longer has failed: a hanging connection holds up nothing for longer. */
const LIMIT_MS = 3_000

export function createSwitches<Registry extends SwitchRegistry>({
  registry,
  deletions,
  store,
  log,
  now,
  limitMs = LIMIT_MS,
}: {
  registry: Registry
  /** What each switch with `deletes: true` would delete. */
  deletions: Readonly<Record<string, CountDeletion>>
  store: SwitchStore
  log: Log
  now: () => Date
  limitMs?: number
}) {
  type Name = keyof Registry & string

  let values = new Map<string, boolean>()
  /** Advances on each change made here: a read that started before one may have missed it. */
  let changes = 0
  let failing = false

  /** The definition behind a name from outside; own keys only, or "constructor" would be a switch. */
  const definitionOf = (name: string): SwitchDefinition =>
    (Object.hasOwn(registry, name) ? registry[name] : undefined) ?? refuse("unknown_switch")

  const stateOf = (name: string, stored: StoredSwitch | null): SwitchState => {
    const definition = definitionOf(name)
    return {
      name,
      definition,
      on: stored?.on ?? definition.default,
      reviewDue: definition.reviewBy !== null && definition.reviewBy <= romeDay(now()),
      change: stored && { at: stored.changedAt, bySub: stored.changedBy, reason: stored.reason },
    }
  }

  const readAll = () => withinLimit((signal) => store.all(signal), limitMs)

  async function load() {
    let rows: StoredSwitch[]
    let before: number
    do {
      before = changes
      rows = await readAll()
    } while (before !== changes)
    values = new Map(rows.map((row) => [row.name, row.on]))
  }

  async function refresh() {
    try {
      await load()
      if (failing) log.info({}, "[SWITCHES] reading the switches again")
      failing = false
    } catch (err) {
      if (!failing) log.warn({ err }, "[SWITCHES] cannot read the switches: keeping the last values")
      failing = true
    }
  }

  /** Until a person decides, the variables of `legacyEnv` do: each one set to `on` or `off` is stored. */
  async function copyEnvironment(env: Readonly<Record<string, string | undefined>>) {
    for (const [name, { legacyEnv }] of Object.entries(registry)) {
      const value = legacyEnv && env[legacyEnv]
      if (!value) continue
      if (value !== "on" && value !== "off") {
        log.warn({ switch: name, variable: legacyEnv }, "[SWITCHES] ignoring a variable that is neither on nor off")
        continue
      }
      const on = value === "on"
      const reason = `Copied from ${legacyEnv}`
      let copied = false
      const decide = (current: StoredSwitch | null): SwitchValue | null => {
        if (current && (current.changedBy !== null || (current.on === on && current.reason === reason))) return null
        copied = true
        return { on, reason, changedBy: null, changedAt: now() }
      }
      // One that is late fails the startup; if it still arrives, it stores what the next startup would.
      const stored = await withinLimit(() => store.update(name, decide), limitMs)
      if (copied) log.info({ switch: name, variable: legacyEnv, on }, "[SWITCHES] copied a variable")
      else if (stored?.changedBy != null)
        log.info({ switch: name, variable: legacyEnv }, "[SWITCHES] ignoring a variable: a person set the switch")
    }
  }

  async function count(name: string): Promise<Deletion> {
    try {
      const counter = Object.hasOwn(deletions, name) ? deletions[name] : undefined
      if (!counter) throw new Error("no count for this switch")
      return await counter()
    } catch (err) {
      log.error({ err, switch: name }, "[SWITCHES] cannot count what a switch would delete")
      return refuse("count_unavailable")
    }
  }

  return {
    /** The value in memory, at most a few seconds old. For work on a request. */
    isOn: (name: Name): boolean => values.get(name) ?? (registry[name] as SwitchDefinition).default,

    /** The stored value, for jobs that delete data: false when it can't be read. */
    async isOnNow(name: Name): Promise<boolean> {
      try {
        return stateOf(name, await withinLimit((signal) => store.find(name, signal), limitMs)).on
      } catch (err) {
        log.error({ err, switch: name }, "[SWITCHES] cannot read a switch: taking it as off")
        return false
      }
    },

    /** Reads every value into memory. When it can't, the last ones stay. */
    refresh,

    /**
     * Copies the environment's values, reads the switches, and reads them again every `everyMs` until `stop`. Fails if
     * the copy or the first read does, or is late.
     */
    async start({
      env,
      everyMs = REFRESH_MS,
    }: {
      env: Readonly<Record<string, string | undefined>>
      everyMs?: number
    }) {
      await copyEnvironment(env)
      await load()
      let reading: Promise<void> | null = null
      const timer = setInterval(() => {
        reading ??= refresh().finally(() => {
          reading = null
        })
      }, everyMs)
      return {
        stop: async () => {
          clearInterval(timer)
          await reading
        },
      }
    },

    /** What the registry says about a name from outside. */
    definition: definitionOf,

    async list(): Promise<SwitchState[]> {
      const stored = new Map((await readAll()).map((row) => [row.name, row]))
      return Object.keys(registry).map((name) => stateOf(name, stored.get(name) ?? null))
    },

    /** What turning it on would delete now; null if it deletes nothing. */
    preview: async (name: string): Promise<Deletion | null> => (definitionOf(name).deletes ? count(name) : null),

    /** `changed` is false when `by` asked for what a person had already decided. */
    async set({ name, on, expected, reason, confirm }: SwitchChange, by: string) {
      const definition = definitionOf(name)
      let deletion: Deletion | null = null
      // Turning it on is what starts deleting. A caller wrong about `expected` is refused below.
      if (definition.deletes && on && !expected) {
        if (confirm !== name) refuse("confirm_mismatch")
        deletion = await count(name)
      }
      let changed = false
      const stored = await store.update(name, (current) => {
        const before = current?.on ?? definition.default
        if (before !== expected) refuse("switch_changed")
        changed = on !== before || !current || current.changedBy === null
        return changed ? { on, reason, changedBy: by, changedAt: now() } : null
      })
      changes += 1
      const state = stateOf(name, stored)
      values.set(name, state.on)
      return { changed, before: expected, state, wouldDelete: deletion?.count ?? null }
    },
  }
}

export type Switches = Pick<ReturnType<typeof createSwitches>, "definition" | "list" | "preview" | "set">
