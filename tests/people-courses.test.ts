import { describe, expect, it, vi } from "vitest"
import type { Course } from "@/people/contract"
import { createPeopleService } from "@/people/service"
import type { PeopleStore } from "@/people/types"
import { COURSES, harness, master, viewer } from "./people-fixtures"

const course = (code: number, name: string, fields: Partial<Course> = {}): Course => ({
  code,
  name,
  level: "bachelor",
  school: "3i",
  regulation: "96/23",
  campuses: ["Milano Leonardo"],
  languages: ["Italiano"],
  active: true,
  ...fields,
})
/**
 * Every ordering rule at once: school before level before name, the Italian collation (lowercase and accented names
 * among the others, not after them) and the code between two versions of one course.
 */
const MORE: Course[] = [
  course(9001, "ingegneria dei materiali"),
  course(9002, "Ingegneria Aerospaziale", { level: "master" }),
  course(9003, "Architettura", { school: "auic", level: "single-cycle", active: false }),
  course(9004, "Èlettronica"),
  course(9005, "Ingegneria Civile", { school: "icat" }),
  course(9000, "Ingegneria Civile", { school: "icat", regulation: "270", active: false }),
  course(9006, "Design del Prodotto", { school: "design", level: "master", campuses: [], languages: [] }),
]

/** The service as it was: the courses come from the register, read in a People transaction. */
const legacy = (store: PeopleStore): PeopleStore => ({
  ...store,
  listCourses: () => store.transaction(async (u) => Object.values(u.state.courses)),
})

/** The current service and one on the legacy read, over the same store. */
function both(h: ReturnType<typeof harness>) {
  const options = {
    dashboardUrl: "https://admin.example.org",
    directory: async () => h.accounts,
    peopleRoles: h.auth.auth,
    telegramUsernames: async () => new Map(),
    sendMail: async () => {},
  }
  return {
    direct: createPeopleService({ store: h.store, ...options }),
    old: createPeopleService({ store: legacy(h.store), ...options }),
  }
}

describe("listing courses", () => {
  it("reads them on their own, without a People transaction", async () => {
    const h = harness()
    const transaction = vi.spyOn(h.store, "transaction")
    const listCourses = vi.spyOn(h.store, "listCourses")
    await h.service.listCourses(master)
    expect(listCourses).toHaveBeenCalledTimes(1)
    expect(transaction).not.toHaveBeenCalled()
  })

  it("answers while a People transaction holds the register", async () => {
    const h = harness()
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered = () => {}
    const holding = new Promise<void>((resolve) => {
      entered = resolve
    })
    const writer = h.store.transaction(async () => {
      entered()
      await held
    })
    await holding
    let committed = false
    void writer.then(() => {
      committed = true
    })
    expect(await h.service.listCourses(master)).toHaveLength(COURSES.length)
    expect(committed).toBe(false)
    release()
    await writer
  })

  it("returns values the caller can change without changing the next answer", async () => {
    const h = harness()
    const first = await h.service.listCourses(master)
    first[0].name = "Changed"
    first[0].campuses.push("Piacenza")
    first.pop()
    const second = await h.service.listCourses(master)
    expect(second).toHaveLength(COURSES.length)
    expect(second.map((c) => c.name)).not.toContain("Changed")
    expect(second.flatMap((c) => c.campuses)).not.toContain("Piacenza")
    expect(Object.fromEntries(COURSES.map((c) => [c.code, c]))).toEqual(h.state().courses)
  })

  it("matches the register's read: every course, inactive ones included, in the same order", async () => {
    const h = harness()
    await h.store.transaction(async (u) => {
      for (const c of MORE) u.state.courses[c.code] = c
    })
    const { direct, old } = both(h)
    const expected = await old.listCourses(master)
    expect(await direct.listCourses(master)).toEqual(expected)
    expect(expected.map((c) => c.code)).toEqual([9003, 9000, 9005, 9004, 9001, 358, 531, 9002, 1162, 9006])
  })

  it("matches the register's read once a course is retired", async () => {
    const h = harness()
    await h.store.transaction(async (u) => {
      u.state.courses[531] = { ...u.state.courses[531], active: false }
    })
    const { direct, old } = both(h)
    expect(await direct.listCourses(master)).toEqual(await old.listCourses(master))
    expect((await direct.listCourses(master)).filter((c) => !c.active).map((c) => c.code)).toEqual([358, 531])
  })

  it("matches the register's read with no courses", async () => {
    const h = harness()
    await h.store.transaction(async (u) => {
      for (const code of Object.keys(u.state.courses)) delete u.state.courses[code]
    })
    const { direct, old } = both(h)
    expect(await old.listCourses(master)).toEqual([])
    expect(await direct.listCourses(master)).toEqual([])
  })

  it("refuses a viewer without people:read before reading anything", async () => {
    const h = harness()
    const listCourses = vi.spyOn(h.store, "listCourses")
    const transaction = vi.spyOn(h.store, "transaction")
    const { direct, old } = both(h)
    for (const denied of [
      viewer("member", ["admin:access", "people:self"]),
      viewer("lead", ["admin:access", "people:write", "people:link"]),
      viewer("nobody", []),
    ]) {
      const refusal = { code: "FORBIDDEN", cause: { reason: "missing_permission" } }
      await expect(old.listCourses(denied)).rejects.toMatchObject(refusal)
      await expect(direct.listCourses(denied)).rejects.toMatchObject(refusal)
    }
    expect(listCourses).not.toHaveBeenCalled()
    expect(transaction).not.toHaveBeenCalled()
  })
})
