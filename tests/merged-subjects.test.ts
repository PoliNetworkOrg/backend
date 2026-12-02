import { describe, expect, it } from "vitest"
import { createDirectory } from "@/regulations/directory"

describe("the Regolamenti directory after an account merge", () => {
  const people = [{ sub: "anna-aps", name: "Anna Bianchi", email: "anna@polinetwork.org" }]
  const merged: Record<string, string> = { "anna-google": "anna-aps" }
  const directory = createDirectory(async () => people, {
    aliases: {
      resolve: async (sub) => merged[sub] ?? sub,
      former: async (sub) => Object.keys(merged).filter((from) => merged[from] === sub),
    },
  })

  it("names a merged subject after the user it belongs to now", async () => {
    expect(await directory.find("anna-google")).toEqual({
      id: "anna-aps",
      name: "Anna Bianchi",
      email: "anna@polinetwork.org",
    })
    expect(await directory.person("someone-else")).toEqual({ id: "someone-else", name: "someone-else", email: null })
  })

  it("lists the subjects merged into a user", async () => {
    expect(await directory.formerSubjects("anna-aps")).toEqual(["anna-google"])
    expect(await createDirectory(async () => people).formerSubjects("anna-aps")).toEqual([])
  })
})
