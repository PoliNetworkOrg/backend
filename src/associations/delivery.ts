import type { DB } from "@/db"
import { logger } from "@/logger"
import { type PeopleRoles, RoleChangeError, type RoleDirectory, type RoleResult } from "@/people/roles"
import type { RoleDrift } from "./contract"
import { type Record, type RoleIntent, roleDecision } from "./service"
import { claimRoleSync, updateLeased } from "./store-pg"

export function compareAssociationRoles(
  records: Record[],
  directory: RoleDirectory,
  pending: readonly string[]
): RoleDrift {
  const bound = new Set(directory.roles.filter((role) => role.binding === "association").map((role) => role.key))
  if (!bound.size) return { status: "unconfigured", items: [] }
  const waiting = new Set(pending)
  // Auth can report the merged account before its event updates the registry.
  for (const merge of directory.merged ?? []) {
    waiting.add(merge.from)
    waiting.add(merge.into)
  }
  const expected = new Map(
    records
      .filter((record) => record.registered && record.status !== "archived")
      .flatMap((record) =>
        record.members.filter((member) => member.active).map((member) => [member.sub, member.name] as const)
      )
  )
  const actual = new Map(
    directory.users.filter((user) => user.roles.some((key) => bound.has(key))).map((user) => [user.sub, user.name])
  )
  const items: RoleDrift["items"] = []
  for (const [sub, name] of expected)
    if (!waiting.has(sub) && !actual.has(sub)) items.push({ sub, name, kind: "missing" })
  for (const [sub, name] of actual)
    if (!waiting.has(sub) && !expected.has(sub)) items.push({ sub, name, kind: "extra" })
  return { status: "checked", items: items.sort((a, b) => a.name.localeCompare(b.name, "it")) }
}

/**
 * Why Auth's answer doesn't show the role where the change wanted it, or null when it does. Auth answers success even
 * when no role is bound to `association` (it skips the concept), so success alone doesn't mean the role changed.
 */
export function roleOutcomeProblem(result: RoleResult, active: boolean) {
  const bound = result.roles.filter((role) => role.binding === "association").map((role) => role.key)
  // Nothing bound means nothing to take back; a `give` then gave nothing (Auth may also refuse it, with 409).
  if (!bound.length) return active ? "PoliNetwork Auth has no role bound to association" : null
  if (bound.some((key) => result.held.includes(key)) !== active)
    return active ? "PoliNetwork Auth did not give the role" : "PoliNetwork Auth still lists the role"
  return null
}

/**
 * Gives or takes back the representative role in PoliNetwork Auth, for the changes `associationRoleSync` holds. Each row
 * is leased under a token of its own (`claimRoleSync`), and a person's changes go one at a time, in `seq` order. On its
 * first attempt it decides, against every record, whether there is anything to send: `give` only while the person
 * still represents an association, `drop` only once they represent none, `sync` either way. Every write, the decision
 * included, holds only while the attempt still has its lease (`updateLeased`); the last one renews it just before the
 * call, so an attempt that stalled and lost the row to another sends nothing. The lease (5 minutes in production) far
 * outlasts the call's timeout (10 seconds). Auth checks the actor again (`associations:review` + `admin:access` to give; anyone may
 * give up their own role). An unanswered command is retried with the same ID and payload, with capped backoff and
 * without limit, so a person's later changes never overtake it; after a few attempts operators see it as stuck, with
 * the last error, and can send it again or dismiss it. A refusal, or an answer where the role didn't change (no role
 * bound to `association`), is kept as the outcome and shown to operators until they retry or dismiss it.
 */
export async function deliverRoleChanges(
  db: typeof DB,
  records: () => Promise<Record[]>,
  roles: PeopleRoles,
  leaseMs: number
) {
  for (let n = 0; n < 20; n++) {
    const row = await claimRoleSync(db, leaseMs)
    if (!row) break
    const close = (outcome: string) => updateLeased(db, row, { doneAt: new Date(), outcome, leasedUntil: null })
    let active = row.active
    if (active === null) {
      active = roleDecision(await records(), row.sub, row.intent as RoleIntent)
      if (active === null) {
        await close("skipped")
        continue
      }
    }
    // Keep the decision and renew the lease, only if this attempt still holds the row.
    if (!(await updateLeased(db, row, { active, leasedUntil: new Date(Date.now() + leaseMs) }))) continue
    try {
      const result = await roles.change({
        id: row.id,
        actor: row.actor,
        sub: row.sub,
        reason: row.reason,
        changes: [{ kind: "association", active }],
      })
      const problem = roleOutcomeProblem(result, active)
      if (problem) logger.warn({ id: row.id, problem }, "Association role not changed")
      await close(problem ?? "applied")
    } catch (error) {
      if (error instanceof RoleChangeError && !error.unanswered) {
        logger.warn({ id: row.id, status: error.status, cause: error.message }, "Association role change refused")
        await close(error.message)
      } else {
        logger.error({ error, id: row.id }, "Association role change not delivered")
        const reason = error instanceof RoleChangeError ? `${error.status} ${error.message}` : String(error)
        await updateLeased(db, row, {
          attempts: row.attempts + 1,
          lastError: reason.slice(0, 500),
          nextAttempt: new Date(Date.now() + Math.min(3600, 60 * 2 ** Math.min(row.attempts, 6)) * 1000),
          leasedUntil: null,
        })
      }
    }
  }
}
