import { describe, expect, it } from "vitest"
import {
  collapseDuplicates,
  contextScore,
  currentAcademicYear,
  familyKey,
  type GroupFeatures,
  type GroupKey,
  groupAcademicYear,
  groupBadges,
  isRecommendable,
  labelAcademicYear,
  normalizeText,
  noSignals,
  parseYearSwitch,
  queryTokens,
  type RankableGroup,
  rankGroups,
  scoreGroup,
  signalsScore,
  textScore,
  titleAcademicYears,
  WEIGHTS,
  yearScore,
} from "@/groups/ranking"

let nextId = 1
const group = (title: string, extra: Partial<RankableGroup> = {}): RankableGroup => ({
  id: nextId++,
  type: "tg",
  title,
  tag: null,
  labels: [],
  similarity: 0,
  ...extra,
})
const text = (title: string, query: string, extra: Partial<RankableGroup> = {}) =>
  textScore(group(title, extra), queryTokens(query))
const ranked = (groups: RankableGroup[], query?: string, academicYear = 2026) =>
  rankGroups(groups, query, { academicYear }).map((g) => g.title)

describe("currentAcademicYear", () => {
  it("changes on 1 August by default", () => {
    expect(currentAcademicYear(new Date("2026-07-31T23:59:59Z"))).toBe(2025)
    expect(currentAcademicYear(new Date("2026-08-01T00:00:00Z"))).toBe(2026)
    expect(currentAcademicYear(new Date("2026-12-11T12:00:00Z"))).toBe(2026)
    expect(currentAcademicYear(new Date("2027-01-15T12:00:00Z"))).toBe(2026)
  })

  it("takes another switch date", () => {
    const september = parseYearSwitch("09-15")
    expect(september).toEqual({ month: 9, day: 15 })
    expect(currentAcademicYear(new Date("2026-09-14T12:00:00Z"), september)).toBe(2025)
    expect(currentAcademicYear(new Date("2026-09-15T00:00:00Z"), september)).toBe(2026)
    expect(() => parseYearSwitch("8-1")).toThrow()
    expect(() => parseYearSwitch("13-01")).toThrow()
  })

  it("requires a calendar date that occurs every year", () => {
    expect(parseYearSwitch("04-30")).toEqual({ month: 4, day: 30 })
    expect(parseYearSwitch("02-28")).toEqual({ month: 2, day: 28 })
    expect(() => parseYearSwitch("04-31")).toThrow()
    expect(() => parseYearSwitch("02-29")).toThrow()
  })
})

describe("academic years in titles and labels", () => {
  it("reads the ways titles write them", () => {
    expect(titleAcademicYears("Informatica 24/25")).toEqual([2024])
    expect(titleAcademicYears("Informatica 2024/2025")).toEqual([2024])
    expect(titleAcademicYears("Informatica 2024-25")).toEqual([2024])
    expect(titleAcademicYears("Informatica (2024 / 25)")).toEqual([2024])
    expect(titleAcademicYears("Matricole 2019/20 e 20-21")).toEqual([2019, 2020])
  })

  it("ignores numbers that aren't two consecutive years", () => {
    expect(titleAcademicYears("Analisi 1 - 2")).toEqual([])
    expect(titleAcademicYears("Fisica 24/26")).toEqual([])
    expect(titleAcademicYears("Corso 12345/12346")).toEqual([])
    expect(titleAcademicYears("Analisi 2")).toEqual([])
  })

  it("reads cohort labels", () => {
    expect(labelAcademicYear("didattica.ing-ind-inf.lt.ingegneria-informatica.24-25")).toBe(2024)
    expect(labelAcademicYear("didattica.ing-ind-inf.lt.ingegneria-informatica")).toBeNull()
    expect(labelAcademicYear("didattica.x.lt.y.24-26")).toBeNull()
    expect(labelAcademicYear("ita")).toBeNull()
  })

  it("takes a group's latest year", () => {
    expect(groupAcademicYear({ title: "Informatica", labels: ["didattica.x.lt.informatica.25-26"] })).toBe(2025)
    expect(groupAcademicYear({ title: "Informatica 23/24", labels: ["didattica.x.lt.informatica.24-25"] })).toBe(2024)
    expect(groupAcademicYear({ title: "Informatica", labels: [] })).toBeNull()
  })

  it("boosts the current cohort and demotes older ones progressively", () => {
    const score = (title: string) => yearScore({ title, labels: [] }, 2026)
    expect(score("Informatica 26/27")).toBe(WEIGHTS.currentYear)
    expect(score("Informatica 27/28")).toBe(WEIGHTS.nextYear)
    expect(score("Informatica")).toBe(0)
    expect(score("Informatica 25/26")).toBeLessThan(0)
    expect(score("Informatica 24/25")).toBeLessThan(score("Informatica 25/26"))
    expect(score("Informatica 2010/2011")).toBe(WEIGHTS.pastYearsFloor)
  })
})

describe("text relevance", () => {
  it("normalises case, accents and punctuation", () => {
    expect(normalizeText("  Città   Studi – Àula_3! ")).toBe("citta studi aula 3")
    expect(text("Lab Süd – Prof. Groß", "sud gross")).toBe(WEIGHTS.titleWords + WEIGHTS.wholeWords)
  })

  it("needs every word but stop words, and keeps Roman numerals and numbers whole", () => {
    expect(queryTokens("Basi di Dati").map((t) => [t.word, t.required])).toEqual([
      ["basi", true],
      ["di", false],
      ["dati", true],
    ])
    expect(queryTokens("di").map((t) => t.required)).toEqual([true])
    expect(queryTokens("analisi 1")[1]).toMatchObject({ exact: ["1", "i"], prefix: false })
    expect(queryTokens("analisi I")[1]).toMatchObject({ exact: ["i", "1"], prefix: false })
    expect(queryTokens("informatica b")[1]).toMatchObject({ exact: ["b"], prefix: false })
  })

  it("treats inherited object property names as ordinary words", () => {
    expect(queryTokens("constructor")[0]).toMatchObject({ exact: ["constructor"], prefix: true })
    expect(text("Constructors Lab", "constructor")).toBe(WEIGHTS.titleWords + WEIGHTS.titleStart)
  })

  it("ranks an exact title over all words in the title, over words in labels, over trigram similarity", () => {
    const exact = text("Informatica 26/27", "informatica")
    const inTitle = text("Ingegneria Informatica", "informatica")
    const prefix = text("Ingegneria Informatica", "informat")
    const inLabels = text("Matricole", "informatica", { labels: ["didattica.x.lt.ingegneria-informatica"] })
    const inTag = text("Gruppo Ufficiale", "informatica", { tag: "PoliInformatica" })
    const fuzzy = text("Ingegneria Informatica", "informatca", { similarity: 0.73 })
    expect(exact).toBe(WEIGHTS.exactTitle)
    expect(inTitle).toBeGreaterThan(prefix)
    expect(prefix).toBeGreaterThan(inLabels)
    expect(inLabels).toBe(inTag)
    expect(inLabels).toBeGreaterThan(fuzzy)
    expect(fuzzy).toBeCloseTo(WEIGHTS.similarity * 0.73)
    expect(text("Anything", "")).toBe(0)
  })

  it("prefers the words in the typed order, but finds them in any", () => {
    const ordered = text("Basi di Dati", "dati basi")
    expect(text("Sistemi Informativi e Basi di Dati", "basi di dati")).toBeGreaterThan(ordered)
    expect(ordered).toBeGreaterThanOrEqual(WEIGHTS.titleWords)
  })

  it("matches numerals both ways and never a different number", () => {
    expect(text("Analisi I", "analisi 1")).toBe(WEIGHTS.exactTitle)
    expect(text("Analisi Matematica 1", "analisi i")).toBeGreaterThanOrEqual(WEIGHTS.titleWords)
    expect(text("Analisi Matematica 2", "analisi 1")).toBeLessThan(WEIGHTS.allWords)
    expect(text("Analisi 12", "analisi 1")).toBeLessThan(WEIGHTS.allWords)
  })
})

describe("score", () => {
  it("demotes no-reco groups, which are not recommendable", () => {
    const junk = group("Overwatch [use the other group]", { labels: ["no-reco"] })
    expect(isRecommendable(junk)).toBe(false)
    expect(isRecommendable(group("Overwatch"))).toBe(true)
    expect(scoreGroup(junk, queryTokens("overwatch"), { academicYear: 2026 }).curation).toBe(WEIGHTS.noReco)
  })

  it("boosts the context's course, campus and language", () => {
    const course = "didattica.ing-ind-inf.lt.ingegneria-informatica"
    const cohort = { title: "Informatica 26/27", labels: [`${course}.26-27`, "leonardo", "ita"] }
    expect(contextScore(cohort, undefined)).toBe(0)
    expect(contextScore(cohort, { course })).toBe(WEIGHTS.contextCourse)
    expect(contextScore(cohort, { course: `${course}.` })).toBe(WEIGHTS.contextCourse)
    expect(contextScore(cohort, { course: "didattica.ing-ind-inf.lt.ingegneria" })).toBe(0)
    expect(contextScore(cohort, { campus: "Leonardo" })).toBe(WEIGHTS.contextCampus)
    expect(contextScore(cohort, { campus: "bovisa" })).toBe(0)
    expect(contextScore(cohort, { language: "it" })).toBe(WEIGHTS.contextLanguage)
    expect(contextScore({ title: "Computer Science (ENG)", labels: [] }, { language: "en" })).toBe(
      WEIGHTS.contextLanguage
    )
    expect(contextScore(cohort, { language: "en" })).toBe(0)
  })

  it("treats missing signals as neutral", async () => {
    expect(await noSignals.features(["tg:1"])).toEqual(new Map())
    expect(signalsScore(undefined)).toBe(0)
    expect(signalsScore({})).toBe(0)
    expect(signalsScore({ clicks: Number.NaN })).toBe(0)
    expect(signalsScore({ clicks: -3 })).toBe(0)
    expect(signalsScore({ clicks: 1 })).toBeGreaterThan(0)
    expect(signalsScore({ clicks: 100 })).toBe(WEIGHTS.signal)
    expect(signalsScore({ clicks: 1e9 })).toBe(WEIGHTS.signal)
  })

  it("lets clicks outweigh a small difference in the match, not a large one", () => {
    const starts = group("Informatica Teorica", { id: 1 })
    const contains = group("Fondamenti di Informatica", { id: 2 })
    const busy = new Map<GroupKey, GroupFeatures>([["tg:2", { clicks: 40 }]])
    const search = (features?: typeof busy) =>
      rankGroups([starts, contains], "informatica", { academicYear: 2026, features }).map((g) => g.id)
    expect(search()).toEqual([1, 2])
    expect(search(busy)).toEqual([2, 1])

    const exact = group("Analisi I", { id: 1 })
    const popular = group("Analisi Matematica 1", { id: 2 })
    const features = new Map<GroupKey, GroupFeatures>([["tg:2", { clicks: 1e9 }]])
    const order = rankGroups([popular, exact], "analisi 1", { academicYear: 2026, features }).map((g) => g.id)
    expect(order).toEqual([1, 2])
  })

  it("marks popular groups, never those that are not recommendable", () => {
    expect(groupBadges(group("Fisica"), { popular: true })).toEqual(["popular"])
    expect(groupBadges(group("Fisica"), { popular: false, clicks: 50 })).toBeUndefined()
    expect(groupBadges(group("Fisica"), undefined)).toBeUndefined()
    expect(groupBadges(group("Fisica", { labels: ["no-reco"] }), { popular: true })).toBeUndefined()
  })

  it("ranks with signals by platform and id", () => {
    const tg = group("Fisica", { id: 5, type: "tg" })
    const wa = group("Fisica", { id: 5, type: "wa" })
    const features = new Map<GroupKey, GroupFeatures>([["wa:5", { clicks: 50 }]])
    const order = rankGroups([tg, wa], "fisica", { academicYear: 2026, features }).map((g) => g.type)
    expect(order).toEqual(["wa", "tg"])
  })
})

describe("order", () => {
  it("puts the current cohort first and older cohorts after the groups without a year", () => {
    expect(
      ranked(
        [
          group("Informatica 23/24"),
          group("Fondamenti di Informatica"),
          group("Ingegneria Informatica 2026/2027"),
          group("Ingegneria Informatica 2025-26"),
        ],
        "informatica"
      )
    ).toEqual([
      "Ingegneria Informatica 2026/2027",
      "Fondamenti di Informatica",
      "Ingegneria Informatica 2025-26",
      "Informatica 23/24",
    ])
  })

  it("keeps duplicates and sections together, where the best of them is", () => {
    const order = ranked(
      [
        group("Basi di Dati - Sez. M-Z"),
        group("Sistemi Informativi e Basi di Dati"),
        group("Basi di Dati 2"),
        group("Basi di dati", { type: "wa" }),
        group("Basi di Dati - Sez. A-L"),
        group("Basi di Dati", { type: "tg" }),
      ],
      "basi di dati"
    )
    // The two duplicates tie, and ties go by title: lower case first.
    expect(order.slice(0, 4)).toEqual([
      "Basi di dati",
      "Basi di Dati",
      "Basi di Dati - Sez. A-L",
      "Basi di Dati - Sez. M-Z",
    ])
  })

  it("pulls up neither a past cohort's section nor a no-reco duplicate next to the best group", () => {
    const order = ranked(
      [
        group("Fisica - Sez. A 2026/2027"),
        group("Fisica - Sez. B 2020/2021"),
        group("Fisica Tecnica"),
        group("Ingegneria Fisica 26/27", { labels: ["no-reco"] }),
        group("Ingegneria Fisica 26/27"),
      ],
      "fisica"
    )
    expect(order).toEqual([
      "Fisica - Sez. A 2026/2027",
      "Ingegneria Fisica 26/27",
      "Fisica Tecnica",
      "Ingegneria Fisica 26/27",
      "Fisica - Sez. B 2020/2021",
    ])
    const groups = [
      group("Ingegneria Informatica 26/27"),
      group("Ingegneria Informatica 26/27", { labels: ["no-reco"] }),
      group("Informatica"),
      group("Ingegneria Informatica"),
    ]
    const result = rankGroups(groups, "informatica", { academicYear: 2026 })
    expect(result.map((g) => g.id)).toEqual([groups[0].id, groups[2].id, groups[3].id, groups[1].id])
  })

  it("names families by title without sections, keeping years and numbers", () => {
    expect(familyKey("Basi di Dati - Sez. A-L")).toBe("basi di dati")
    expect(familyKey("Basi di Dati (Sezione Cremona)")).toBe("basi di dati")
    expect(familyKey("Fisica [Prof. Rossi]")).toBe("fisica")
    expect(familyKey("Informatica B")).toBe("informatica")
    expect(familyKey("Analisi Matematica 1 - Sez. A-K")).toBe("analisi matematica 1")
    expect(familyKey("Fisica I")).toBe("fisica i")
    expect(familyKey("Informatica 24/25")).not.toBe(familyKey("Informatica 26/27"))
    expect(familyKey("Fisica - Sez. B 2021/2022")).toBe("fisica 2021")
    expect(familyKey("Fisica - Sez. A 2025/2026")).toBe("fisica 2025")
    expect(familyKey("Informatica Gruppo 21/22")).not.toBe(familyKey("Informatica Gruppo 26/27"))
    expect(familyKey("Analisi 1 Prof. Bianchi 20/21")).not.toBe(familyKey("Analisi 1 Prof. Rossi 24/25"))
    expect(familyKey("Informatica A 2025-26")).toBe(familyKey("Informatica B 25/26"))
    expect(familyKey("Sezione")).toBe("sezione")
  })

  it("keeps sections with the same cohort together when the year comes from labels", () => {
    const order = rankGroups(
      [
        group("Informatica A", { labels: ["didattica.x.lt.informatica.26-27", "leonardo"] }),
        group("Informatica B", { labels: ["didattica.x.lt.informatica.20-21"] }),
        group("Informatica - Sez. D 26/27"),
        group("Fondamenti di Informatica 26/27", { labels: ["leonardo"] }),
      ],
      "informatica",
      { academicYear: 2026, context: { campus: "leonardo" } }
    ).map((group) => group.title)
    expect(order).toEqual([
      "Informatica A",
      "Informatica - Sez. D 26/27",
      "Fondamenti di Informatica 26/27",
      "Informatica B",
    ])
  })

  it("is stable on ties: by title, then platform, then id", () => {
    const groups = [group("B", { id: 2, type: "wa" }), group("B", { id: 1, type: "wa" }), group("A"), group("B")]
    expect(rankGroups(groups, undefined, { academicYear: 2026 }).map((g) => `${g.title}:${g.type}:${g.id}`)).toEqual([
      `A:tg:${groups[2].id}`,
      `B:tg:${groups[3].id}`,
      "B:wa:1",
      "B:wa:2",
    ])
  })

  it("collapses duplicates for recommendations, without no-reco groups", () => {
    const list = rankGroups(
      [group("Fisica 26/27"), group("Fisica 26/27", { type: "wa" }), group("Chimica", { labels: ["no-reco"] })],
      undefined,
      { academicYear: 2026 }
    )
    expect(collapseDuplicates(list).map((g) => [g.title, g.type])).toEqual([["Fisica 26/27", "tg"]])
  })

  it("keeps the best duplicate even when family ordering puts another copy first", () => {
    const nextCohort = "didattica.x.lt.informatica.27-28"
    const boostedSection = group("Informatica A", { labels: [nextCohort, "leonardo", "ita"] })
    const firstCopy = group("Informatica", { labels: [nextCohort] })
    const bestCopy = group("Informatica", { type: "wa", labels: ["leonardo", "ita"] })
    const tiedCopy = group("Informatica", { type: "wa", labels: ["leonardo", "ita"] })
    const ranked = rankGroups([boostedSection, firstCopy, bestCopy, tiedCopy], undefined, {
      academicYear: 2026,
      context: { campus: "leonardo", language: "it" },
    })
    expect(ranked.map((g) => g.id)).toEqual([boostedSection.id, firstCopy.id, bestCopy.id, tiedCopy.id])
    expect(collapseDuplicates(ranked).map((g) => g.id)).toEqual([boostedSection.id, bestCopy.id])
  })
})
