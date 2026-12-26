import type { SwitchRegistry } from "@/switches/registry"
import type { StoredSwitch, SwitchStore } from "@/switches/service"

/** One switch of each kind. `purge` deletes data. */
export const REGISTRY = {
  safe: {
    title: "Safe",
    description: "On by default.",
    default: true,
    deletes: false,
    permanent: true,
    reviewBy: null,
    waitsFor: null,
    issue: "https://github.com/PoliNetworkOrg/backend/issues/1",
    legacyEnv: "SAFE_FEATURE",
  },
  purge: {
    title: "Purge",
    description: "Deletes synthetic records.",
    default: false,
    deletes: true,
    permanent: false,
    reviewBy: "2027-03-31",
    waitsFor: "The records to expire.",
    issue: "https://github.com/PoliNetworkOrg/backend/issues/2",
    legacyEnv: "PURGE_FEATURE",
  },
} as const satisfies SwitchRegistry

/** The store in memory. `fail` makes every call reject; `rows` is what is stored. */
export function memoryStore(rows = new Map<string, StoredSwitch>()) {
  const state = { fail: false }
  const answer = <T>(value: () => T): Promise<T> =>
    state.fail ? Promise.reject(new Error("connection refused")) : Promise.resolve().then(value)
  const store: SwitchStore = {
    all: () => answer(() => [...rows.values()]),
    find: (name) => answer(() => rows.get(name) ?? null),
    update: (name, decide) =>
      answer(() => {
        const next = decide(rows.get(name) ?? null)
        if (next) rows.set(name, { name, ...next })
        return rows.get(name) ?? null
      }),
  }
  return { rows, state, store }
}

/** A log that keeps its lines as `level message`. */
export function recordingLog() {
  const lines: string[] = []
  const at = (level: string) => (_: object, message: string) => {
    lines.push(`${level} ${message}`)
  }
  return { lines, log: { info: at("info"), warn: at("warn"), error: at("error") } }
}
