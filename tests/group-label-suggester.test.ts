import { describe, expect, it } from "vitest"
import {
  CAMPUS_LABELS,
  cohortSegment,
  courseTargets,
  LANGUAGE_LABELS,
  labelSuggester,
  readCourseTitle,
} from "@/groups/matchers/course-titles"
import { type CatalogueCourse, matchCourseLabels } from "@/groups/matchers/courses"
import { findDuplicates, matchJunk, type TitledGroup } from "@/groups/matchers/hygiene"

// A small catalogue with the shapes of the real one, and labels like the ones in use. Titles are synthetic, modelled on
// how admins write them.
const course = (
  courseCode: number,
  name: string,
  level: CatalogueCourse["level"],
  campuses: string[],
  languages: string[],
  regulation = "96/23"
): CatalogueCourse => ({ courseCode, name, level, campuses, languages, regulation })
const IT = ["Italiano"]
const EN = ["Inglese"]
const COURSES = [
  course(531, "Ingegneria Informatica", "bachelor", ["Milano Leonardo", "Cremona"], IT),
  course(358, "Ingegneria Informatica", "bachelor", ["Milano Leonardo", "Cremona"], IT, "270"),
  course(542, "Computer Science and Engineering", "master", ["Milano Leonardo"], EN),
  course(481, "Computer Science and Engineering - Ingegneria Informatica", "master", ["Milano Leonardo"], EN, "270"),
  course(530, "Ingegneria Gestionale - BV", "bachelor", ["Milano Bovisa"], IT),
  course(528, "Ingegneria Gestionale - CR", "bachelor", ["Cremona"], IT),
  course(514, "Ingegneria Aerospaziale", "bachelor", ["Milano Bovisa"], IT),
  course(522, "Ingegneria Elettrica", "bachelor", ["Milano Leonardo"], IT),
  course(523, "Ingegneria Elettronica", "bachelor", ["Milano Leonardo"], IT),
  course(507, "Ingegneria Civile", "bachelor", ["Milano Leonardo"], ["Italiano", "Inglese"]),
  course(512, "Ingegneria Civile - Civil Engineering", "master", ["Milano Leonardo"], ["Italiano", "Inglese"]),
  course(1020, "Design del Prodotto Industriale", "bachelor", ["Milano Bovisa"], IT),
  course(1021, "Design della Comunicazione", "bachelor", ["Milano Bovisa"], IT),
  course(1024, "Design della Comunicazione", "master", ["Milano Bovisa"], ["Italiano", "Inglese"]),
  course(1029, "Product Service System Design", "master", ["Milano Bovisa"], EN),
  course(1033, "Ingegneria Edile - Architettura", "single-cycle", ["Lecco"], IT),
  course(546, "Energy Engineering", "master", ["Milano Bovisa", "Piacenza"], EN),
  course(1038, "Management of Built Environment", "master", ["Milano Leonardo"], EN),
]
const I = "didattica.industriale"
const D = "didattica.design"
const LABELS = [
  "didattica",
  `${I}.triennale.ingegneria-informatica-leonardo`,
  `${I}.triennale.ingegneria-informatica-leonardo.26-27`,
  `${I}.triennale.ingegneria-informatica-cremona`,
  `${I}.triennale.ingegneria-informatica-online`,
  `${I}.triennale.ingegneria-gestionale-bovisa`,
  `${I}.triennale.ingegneria-gestionale-cremona`,
  `${I}.triennale.ingegneria-aerospaziale`,
  `${I}.triennale.ingegneria-elettrica`,
  `${I}.triennale.ingegneria-elettronica`,
  `${I}.triennale.ingegneria-civile`,
  `${I}.magistrale.ingegneria-civile-magistrale`,
  `${I}.magistrale.computer-science-engineering`,
  `${I}.magistrale.energy-engineering-bovisa`,
  `${I}.magistrale.energy-engineering-piacenza`,
  `${I}.magistrale.management-built-environment`,
  "didattica.auic.magistrale.management-built-environment",
  "didattica.auic.ciclo-unico.ingegneria-edile-architettura",
  `${D}.triennale.design-prodotto`,
  `${D}.triennale.design-comunicazione`,
  `${D}.magistrale.design-comunicazione-magistrale`,
  `${D}.magistrale.product-service-system-design`,
  ...CAMPUS_LABELS,
  ...LANGUAGE_LABELS,
].map((label, index) => ({ labelId: index + 1, label }))
const idOf = (label: string) => LABELS.find((row) => row.label === label)?.labelId ?? 0
/** The crosswalk as a person would have confirmed it. */
const LINKS = matchCourseLabels(LABELS, COURSES).map(({ labelId, courseCode, campus }) => ({
  labelId,
  courseCode,
  campus,
}))
const EXAM_NAMES = new Set(["meccanica", "informatica", "interaction design"])

const suggester = (options: { links?: typeof LINKS; refused?: string[]; academicYear?: number } = {}) =>
  labelSuggester({
    courses: COURSES,
    examNames: EXAM_NAMES,
    targets: courseTargets(LABELS, COURSES, options.links ?? LINKS, new Set(options.refused)),
    known: new Set(LABELS.map(({ label }) => label)),
    academicYear: options.academicYear ?? 2026,
  })
const suggest = suggester()
/** The course and cohort labels a title gets, without the root and the school, and their level. */
const courseLabels = (title: string, labels: string[] = [], by = suggest) =>
  by({ title, labels })
    .labels.filter(({ label }) => label.startsWith("didattica"))
    .map(({ label, confidence }) => [label.replace(/^didattica\.\w+\./, ""), confidence])
const tags = (title: string, labels: string[] = []) =>
  suggest({ title, labels })
    .labels.filter(({ label }) => !label.startsWith("didattica"))
    .map(({ label, confidence }) => [label, confidence])

describe("course and cohort labels", () => {
  it.each([
    ["Polimi Aerospaziale [Generale]", "triennale.ingegneria-aerospaziale"],
    ["Ingegneria Aerospaziale", "triennale.ingegneria-aerospaziale"],
    ["Polimi Aerospaziale LT ✈️", "triennale.ingegneria-aerospaziale"],
    ["Aerospaziale Matricole 24-25", "triennale.ingegneria-aerospaziale.24-25"],
    ["Ingegneria informatica 24/25 PoliMi Cremona", "triennale.ingegneria-informatica-cremona.24-25"],
    ["Ingegneria Informatica Leonardo 2026/2027", "triennale.ingegneria-informatica-leonardo.26-27"],
    ["Polimi Aerospaziale 2025 2026", "triennale.ingegneria-aerospaziale.25-26"],
    ["Ingegneria Informatica Online Polimi", "triennale.ingegneria-informatica-online"],
    ["Polimi Gestionale Bovisa", "triennale.ingegneria-gestionale-bovisa"],
    ["Computer Science and Engineering Polimi Master", "magistrale.computer-science-engineering"],
    ["COMPUTER SCIENCE AND ENGINEERING MSC/MAGISTRALE", "magistrale.computer-science-engineering"],
    ["Computer Science and Engineering - Ingegneria Informatica", "magistrale.computer-science-engineering"],
    ["Ingegneria Informatica MAGISTRALE", "magistrale.computer-science-engineering"],
    ["Energy Engineering Piacenza MAGISTRALE", "magistrale.energy-engineering-piacenza"],
    ["Civil Engineering MAGISTRALE", "magistrale.ingegneria-civile-magistrale"],
    ["Ingegneria Civile Triennale 25/26", "triennale.ingegneria-civile.25-26"],
    ["Ingegneria Edile-Architettura", "ciclo-unico.ingegneria-edile-architettura"],
    ["Aerospaziale Polimi (A-M)", "triennale.ingegneria-aerospaziale"],
    // Not each other's, although the words are alike.
    ["Polimi Elettrica", "triennale.ingegneria-elettrica"],
    ["Polimi Elettronica", "triennale.ingegneria-elettronica"],
  ])("is sure of %s", (title, label) => {
    expect(courseLabels(title)).toEqual([[label, "exact"]])
  })

  it("is not sure of a name that an exam has too", () => {
    expect(courseLabels("Polimi Informatica Leonardo 2026/2027")).toEqual([
      ["triennale.ingegneria-informatica-leonardo.26-27", "high"],
    ])
    expect(courseLabels("INFORMATICA LM")).toEqual([["magistrale.computer-science-engineering", "high"]])
  })

  it("leaves a course that two schools list to a person, with both its labels", () => {
    expect(courseLabels("Management of Built Environment")).toEqual([
      ["magistrale.management-built-environment", "medium"],
      ["magistrale.management-built-environment", "medium"],
    ])
  })

  it("leaves a group for two levels to a person, with both labels", () => {
    expect(courseLabels("Design della Comunicazione (Triennale + Magistrale)")).toEqual([
      ["triennale.design-comunicazione", "medium"],
      ["magistrale.design-comunicazione-magistrale", "medium"],
    ])
  })

  it.each([
    // Several campuses, or two levels.
    ["Ingegneria Informatica 24/25", ["ingegneria-informatica-leonardo.24-25", "ingegneria-informatica-cremona.24-25"]],
    ["Polimi Gestionale", ["ingegneria-gestionale-bovisa", "ingegneria-gestionale-cremona"]],
    ["Design della Comunicazione", ["design-comunicazione", "design-comunicazione-magistrale"]],
    // Part of a name, an acronym, a track next to the name.
    ["Polimi Design del Prodotto", ["design-prodotto"]],
    ["Polimi Design PSSD", ["product-service-system-design"]],
    ["T2I - Computer Science and Engineering Polimi", ["computer-science-engineering"]],
    // A campus the course doesn't have, an exam's name with a year, two cohorts.
    ["Polimi Aerospaziale Lecco", ["ingegneria-aerospaziale"]],
    ["Informatica 24/25 Cremona", ["ingegneria-informatica-cremona.24-25"]],
    ["Polimi Aerospaziale 24/25 25/26", ["ingegneria-aerospaziale.24-25", "ingegneria-aerospaziale.25-26"]],
  ])("leaves %s to a person", (title, slugs) => {
    const found = courseLabels(title)
    expect(found.map(([label]) => label.split(".").slice(1).join("."))).toEqual(slugs)
    expect(new Set(found.map(([, confidence]) => confidence))).toEqual(new Set(["medium"]))
  })

  it.each([
    "Informatica",
    "Meccanica",
    "Analisi 1 [Informatica]",
    "Economia e Organiz. Aziendale - Aerospaziale 19/20",
    "Cineforum Polimi",
    "Polimi Lauree Magistrali [Generale]",
    "Polimi Automazione 2° anno 2018/19",
    "Ingegneria Informatica - Prof. Rossi",
    "24/25",
    "🚀",
    "",
  ])("finds no course in %j", (title) => {
    expect(courseLabels(title)).toEqual([])
  })

  it("adds only the cohort to a group whose course a person chose", () => {
    const own = `${I}.triennale.ingegneria-aerospaziale`
    expect(courseLabels("Polimi Informatica Leonardo", [own])).toEqual([])
    expect(courseLabels("Aero 25/26", [own])).toEqual([["triennale.ingegneria-aerospaziale.25-26", "high"]])
    expect(courseLabels("Aero 25/26", [`${own}.25-26`])).toEqual([])
    expect(courseLabels("Aero 25/26", [`${own}.24-25`])).toEqual([])
  })

  it("files the cohort under the course a person chose, not the one in the title", () => {
    const by = (label: string) =>
      suggest({ title: "Polimi Informatica Leonardo 24/25", labels: [label] })
        .labels.filter((row) => row.label.startsWith("didattica"))
        .map((row) => [row.label, row.courseCode])
    const own = `${I}.triennale.ingegneria-aerospaziale`
    expect(by(own)).toEqual([[`${own}.24-25`, 514]])
    expect(by(`${I}.triennale.unknown`)).toEqual([[`${I}.triennale.unknown.24-25`, null]])
  })

  it("adds no cohort to a label too long for one", () => {
    const path = (length: number) => `${I}.triennale.`.padEnd(length, "x")
    expect(courseLabels("Aero 25/26", [path(122)])).toHaveLength(1)
    expect(courseLabels("Aero 25/26", [path(123)])).toEqual([])
  })

  it("puts a freshmen's group on every course page, while it is current", () => {
    expect(courseLabels("Polimi Matricole 2026/27")).toEqual([["didattica", "medium"]])
    expect(courseLabels("Polimi Matricole 2027/28 - Triennale / Ciclo Unico")).toEqual([["didattica", "medium"]])
    expect(courseLabels("Polimi Matricole 2025/26")).toEqual([])
    expect(courseLabels("Polimi Matricole 2026/27", ["didattica"])).toEqual([])
    expect(courseLabels("Polimi Matricole")).toEqual([])
  })

  it("is sure only through a crosswalk that a person confirmed, and follows what they refused", () => {
    expect(courseLabels("Polimi Aerospaziale", [], suggester({ links: [] }))).toEqual([
      ["triennale.ingegneria-aerospaziale", "high"],
    ])
    const refused = [`${idOf(`${I}.triennale.ingegneria-aerospaziale`)}:514`]
    expect(courseLabels("Polimi Aerospaziale", [], suggester({ links: [], refused }))).toEqual([])
  })

  it("names the course under its newest regulation", () => {
    expect(suggest({ title: "Polimi Informatica Cremona", labels: [] }).labels[0]).toMatchObject({ courseCode: 531 })
    expect(suggest({ title: "Polimi Gestionale", labels: [] }).labels[0]).toMatchObject({ courseCode: null })
  })
})

describe("campus and language labels", () => {
  it("come from the course when it has only one", () => {
    expect(tags("Polimi Aerospaziale")).toEqual([
      ["bovisa", "high"],
      ["ita", "high"],
    ])
    expect(tags("Computer Science and Engineering MAGISTRALE")).toEqual([
      ["leonardo", "high"],
      ["eng", "high"],
    ])
  })

  it("come from the title otherwise", () => {
    expect(tags("Energy Engineering Piacenza MAGISTRALE")).toEqual([
      ["piacenza", "high"],
      ["eng", "high"],
    ])
    expect(tags("Energy Engineering MAGISTRALE")).toEqual([["eng", "high"]])
    expect(tags("Ingegneria Civile Triennale (ENG)")).toEqual([
      ["leonardo", "high"],
      ["eng", "high"],
    ])
    expect(tags("Ingegneria Informatica Online Polimi")).toEqual([
      ["online", "high"],
      ["ita", "high"],
    ])
    expect(tags("Game Theory [LEONARDO] [ENG]")).toEqual([
      ["leonardo", "high"],
      ["eng", "high"],
    ])
    expect(tags("Polimi Cremona 🇮🇹👈")).toEqual([["cremona", "high"]])
  })

  it.each([
    "Casa dello studente Leonardo da Vinci",
    "Corso di inglese",
    "Online Learning Applications",
    "Scambi Bovisa - Leonardo",
    "Aule studio 🇮🇹🇬🇧",
  ])("are not guessed from %s", (title) => {
    expect(tags(title)).toEqual([])
  })

  it("leave alone a group that has one", () => {
    expect(tags("Polimi Aerospaziale", ["leonardo", "eng"])).toEqual([])
    expect(tags("Polimi Aerospaziale", ["leonardo"])).toEqual([["ita", "high"]])
  })

  it("guesses a label's courses only at its own level and campus", () => {
    const label = `${I}.triennale.computer-science-engineering`
    const labels = [{ labelId: 1, label }]
    expect(matchCourseLabels(labels, COURSES).map(({ confidence }) => confidence)).toContain("high")
    const [guess] = courseTargets(labels, COURSES, [], new Set())
    expect([guess.confirmed, guess.courseCodes.size]).toEqual([false, 0])
    const { courseCode } = matchCourseLabels(labels, COURSES)[0]
    const [confirmed] = courseTargets(labels, COURSES, [{ labelId: 1, courseCode, campus: null }], new Set())
    expect([confirmed.confirmed, [...confirmed.courseCodes]]).toEqual([true, [courseCode]])
  })

  it("takes a cohort label's courses only when the course has no label", () => {
    const base = { labelId: 1, label: `${I}.triennale.ingegneria-aerospaziale` }
    const cohort = { labelId: 2, label: `${base.label}.24-25` }
    const links = [{ labelId: 2, courseCode: 514, campus: null }]
    const refused = new Set(COURSES.map((course) => `1:${course.courseCode}`))
    for (const labels of [
      [base, cohort],
      [cohort, base],
    ]) {
      const [target] = courseTargets(labels, COURSES, links, refused)
      expect([target.confirmed, target.courseCodes.size]).toEqual([false, 0])
    }
    const [alone] = courseTargets([cohort], COURSES, links, refused)
    expect([alone.confirmed, [...alone.courseCodes]]).toEqual([true, [514]])
  })

  it("are only labels that exist", () => {
    const bare = labelSuggester({
      courses: COURSES,
      examNames: new Set(),
      targets: [],
      known: new Set(),
      academicYear: 2026,
    })
    expect(bare({ title: "Polimi Aerospaziale", labels: [] }).labels).toEqual([])
  })
})

describe("cohorts that are over", () => {
  const past = (title: string, labels: string[] = [], academicYear = 2026) =>
    suggester({ academicYear })({ title, labels }).pastCohort?.confidence ?? null
  const label = (path: string) => [`${I}.${path}`]

  it("last three years for a bachelor, two for a master and five for a single-cycle course", () => {
    expect(past("Polimi Aerospaziale 23/24")).toBe("high")
    expect(past("Polimi Aerospaziale 24/25")).toBeNull()
    expect(past("Computer Science and Engineering 24/25")).toBe("high")
    expect(past("Computer Science and Engineering 25/26")).toBeNull()
    expect(past("Ingegneria Edile-Architettura 21/22")).toBe("high")
    expect(past("Ingegneria Edile-Architettura 22/23")).toBeNull()
  })

  it("come from the label before the title, and need one of the two", () => {
    expect(past("Gruppo", label("triennale.ingegneria-aerospaziale.23-24"))).toBe("high")
    expect(past("Gruppo 20/21", label("triennale.ingegneria-aerospaziale.24-25"))).toBeNull()
    expect(past("Aero 20/21", label("triennale.ingegneria-aerospaziale"))).toBe("high")
    // The bachelor a person chose lasts three years, whatever master the title names.
    expect(past("Computer Science and Engineering 24/25", label("triennale.ingegneria-aerospaziale"))).toBeNull()
    expect(past("Polimi Aerospaziale")).toBeNull()
    // An exam's group is not a cohort's.
    expect(past("Economia - Aerospaziale 19/20")).toBeNull()
  })

  it("end for a group only with its last cohort", () => {
    const both = [
      ...label("triennale.ingegneria-aerospaziale.22-23"),
      ...label("triennale.ingegneria-aerospaziale.25-26"),
    ]
    expect(past("Gruppo", both)).toBeNull()
    expect(past("Gruppo", both, 2028)).toBe("high")
  })

  it("include the freshmen's groups, by the longest course they are for", () => {
    expect(past("Polimi Matricole 2021/2022")).toBe("high")
    expect(past("Polimi Matricole 2022/23 - Triennale / Ciclo Unico")).toBeNull()
    expect(past("Polimi Matricole 2023/24 - Triennale")).toBe("high")
  })

  it("change with the academic year", () => {
    expect(past("Polimi Aerospaziale 24/25", [], 2027)).toBe("high")
  })
})

describe("titles and labels", () => {
  it("reads what a title says next to the course's name", () => {
    expect(readCourseTitle("Polimi Gestionale 1LM Bovisa 2024-25 [ENG]")).toMatchObject({
      years: [2024],
      levels: ["master"],
      campuses: ["bovisa"],
      languages: ["eng"],
      marked: true,
      parts: ["Gestionale"],
    })
    expect(cohortSegment(2026)).toBe("26-27")
    expect(cohortSegment(2099)).toBe("99-00")
  })

  it("keeps alike course names apart in the crosswalk", () => {
    const of = (label: string) =>
      matchCourseLabels([{ labelId: 1, label }], COURSES).map(({ courseCode, confidence }) => [courseCode, confidence])
    expect(of(`${I}.triennale.ingegneria-elettrica`)).toEqual([[522, "exact"]])
    expect(of(`${I}.triennale.ingegneria-elettronica`)).toEqual([[523, "exact"]])
    // The level in a slug says nothing about the name, and a typo is not an exact one.
    expect(of(`${D}.magistrale.design-comunicazione-magistrale`)).toEqual([[1024, "exact"]])
    expect(of(`${I}.triennale.ingegneria-aereospaziale`)).toEqual([[514, "medium"]])
  })
})

describe("junk", () => {
  it.each([
    ["TEST BOT TS", "medium"],
    ["Gruppo test bot", "high"],
    ["test gruppo 2", "high"],
    ["Test group sept 2021 t1", "medium"],
    ["[Gruppo chiuso] Residenza Einstein - PoliNetwork", "high"],
    ["Closed group", "high"],
    ["MODEL IDENTIFICATION AND DATA ANALYSIS (duplicated)", "high"],
    ["Overwatch [use the other group]", "high"],
  ])("is %s", (title, confidence) => {
    expect(matchJunk(title)?.confidence).toBe(confidence)
  })

  it.each([
    "Gruppo Preparazione Test Architettura",
    "TEST D'INGRESSO INGEGNERIA 2026",
    "Test di ammissione Design",
    "Test TOLC 2026",
    "TEST TOL",
    "TEST ARCHED 2026",
    "Test OFA",
    "Software Testing",
    "Statistica - test e stime",
    "Contest di fotografia",
    "Residenza Einstein",
  ])("is not %s", (title) => {
    expect(matchJunk(title)).toBeNull()
  })
})

describe("duplicates", () => {
  const group = (groupId: number, title: string, more: Partial<TitledGroup> = {}): TitledGroup => ({
    platform: "tg",
    groupId,
    title,
    link: `https://t.me/test${groupId}`,
    labels: [],
    ...more,
  })
  const found = (...groups: TitledGroup[]) => findDuplicates(groups).map(({ group, kind }) => [group.groupId, kind])

  it("are the groups of one platform with one title, all of them", () => {
    expect(found(group(1, "Fisica Tecnica"), group(2, "FISICA  TECNICA!"), group(3, "Fisica"))).toEqual([
      [1, "no_reco"],
      [2, "no_reco"],
    ])
    expect(found(group(1, "Fisica"), group(2, "Fisica", { platform: "wa" }))).toEqual([])
    expect(found(group(1, "🚀"), group(2, "✈️"))).toEqual([])
  })

  it("are proposed to be hidden without a link", () => {
    expect(found(group(1, "Fisica"), group(2, "Fisica", { link: null }))).toEqual([
      [1, "no_reco"],
      [2, "hide"],
    ])
  })

  it("are not the groups whose labels differ, nor the ones already set aside", () => {
    const [a, b] = [{ labels: ["bovisa"] }, { labels: ["lecco"] }]
    expect(found(group(1, "Meccanica", a), group(2, "Meccanica", b))).toEqual([])
    expect(found(group(1, "Meccanica", a), group(2, "Meccanica", b), group(3, "Meccanica"))).toHaveLength(3)
    expect(found(group(1, "Meccanica"), group(2, "Meccanica", { labels: ["no-reco"] }))).toEqual([])
  })
})
