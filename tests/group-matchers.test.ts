import { describe, expect, it } from "vitest"
import { type CatalogueCourse, courseIndex, courseNames, matchCourseLabels } from "@/groups/matchers/courses"
import { type CatalogueExam, examMatcher } from "@/groups/matchers/exams"
import { learnSections, letterRange } from "@/groups/matchers/sections"
import { canonicalWords, isSameWord, similarity } from "@/groups/matchers/text"

// A small made-up catalogue with the shapes of the real one: equal names under several codes, names with the course in
// brackets, sections, and each course once per regulation.
const course = (
  courseCode: number,
  name: string,
  level: CatalogueCourse["level"],
  campuses: string[],
  regulation = "96/23",
  tracks: string[] = []
): CatalogueCourse => ({ courseCode, name, level, campuses, regulation, tracks })

const COURSES = [
  course(531, "Ingegneria Informatica", "bachelor", ["Milano Leonardo", "Cremona"]),
  course(358, "Ingegneria Informatica", "bachelor", ["Milano Leonardo", "Cremona"], "270"),
  course(530, "Ingegneria Gestionale - BV", "bachelor", ["Milano Bovisa"]),
  course(528, "Ingegneria Gestionale - CR", "bachelor", ["Cremona"]),
  course(532, "Ingegneria Matematica", "bachelor", ["Milano Leonardo"], "96/23", ["MTM"]),
  course(1021, "Design della Comunicazione", "bachelor", ["Milano Bovisa"]),
  course(1088, "Design della Comunicazione", "bachelor", ["Milano Bovisa"], "270"),
  course(1033, "Ingegneria Edile - Architettura", "single-cycle", ["Lecco"]),
  course(542, "Computer Science and Engineering", "master", ["Milano Leonardo"]),
  course(481, "Computer Science and Engineering - Ingegneria Informatica", "master", ["Milano Leonardo"], "270"),
  course(557, "Music and Acoustic Engineering", "master", ["Cremona"]),
  course(1029, "Product Service System Design", "master", ["Milano Bovisa"]),
  course(508, "Ingegneria per l'Ambiente e il Territorio", "bachelor", ["Milano Leonardo"]),
  course(519, "Ingegneria dell'Automazione", "bachelor", ["Milano Leonardo"]),
  course(523, "Ingegneria Elettronica", "bachelor", ["Milano Leonardo"]),
  course(522, "Ingegneria Elettrica", "bachelor", ["Milano Leonardo"]),
]
const exam = (examCode: string, nameIt: string, nameEn: string, ...courseCodes: number[]): CatalogueExam => ({
  examCode,
  nameIt,
  nameEn,
  courseCodes,
})
const EXAMS = [
  exam("100001", "ANALISI MATEMATICA 1", "MATHEMATICAL ANALYSIS 1", 531, 358),
  exam("100002", "ANALISI MATEMATICA I", "MATHEMATICAL ANALYSIS I", 530),
  exam("100003", "ANALISI II", "MATHEMATICAL ANALYSIS II", 530),
  exam("100004", "FISICA TECNICA", "THERMODYNAMICS", 530, 528),
  exam("100005", "FISICA TECNICA", "APPLIED PHYSICS", 1033),
  exam("100006", "FONDAMENTI DI INFORMATICA", "FUNDAMENTALS OF COMPUTER SCIENCE", 531, 358),
  exam("100007", "ALGORITMI E PRINCIPI DELL'INFORMATICA", "ALGORITHMS AND PRINCIPLES OF COMPUTER SCIENCE", 531),
  exam(
    "100008",
    "ARCHITETTURA DEI CALCOLATORI E SISTEMI OPERATIVI",
    "COMPUTER ARCHITECTURES AND OPERATING SYSTEMS",
    531
  ),
  exam("100009", "ECONOMIA E ORGANIZZAZIONE AZIENDALE", "BUSINESS ECONOMICS AND ORGANIZATION", 531),
  exam("100010", "MECCANICA (PER ING. INFORMATICA)", "MECHANICS", 531),
  exam("100011", "FORMAL METHODS (UIC 545)", "FORMAL METHODS (UIC 545)", 542),
  exam("100012", "ROOM ACOUSTICS", "ROOM ACOUSTICS", 557),
  exam("100013", "MEASUREMENT SYSTEMS FOR INDUSTRY 4.0", "MEASUREMENT SYSTEMS FOR INDUSTRY 4.0", 542),
  exam("100013", "MEASUREMENT SYSTEMS FOR INDUSTRY 5.0", "MEASUREMENT SYSTEMS FOR INDUSTRY 5.0", 542),
  exam("100014", "FONDAMENTI DI CHIMICA", "CHEMISTRY", 530),
  exam("100015", "ELETTROTECNICA", "BASIC CIRCUIT THEORY", 531),
  exam("100016", "PROBABILITA' E STATISTICA MATEMATICA", "PROBABILITY AND MATHEMATICAL STATISTICS", 532),
  exam("100017", "INFORMATICA A", "COMPUTER SCIENCE A", 532),
  exam("100018", "INFORMATICA B", "COMPUTER SCIENCE B", 530),
  exam("100019", "TECNOLOGIA MECCANICA E QUALITA' [C.I.]", "MANUFACTURING AND QUALITY", 530),
  exam("100020", "MATEMATICA", "MATHEMATICS", 1033),
  exam("100021", "CHIMICA ORGANICA", "ORGANIC CHEMISTRY", 530),
  exam("100022", "CHIMICA GENERALE", "GENERAL CHEMISTRY", 530),
  exam("100023", "GROUP THEORY", "GROUP THEORY", 532),
  exam("100024", "TIROCINIO", "INTERNSHIP", 531),
  exam("100025", "WORKSHOP", "WORKSHOP", 1021),
  exam("100026", "PROVA FINALE", "FINAL EXAM", 531),
  exam("100027", "SIGNALS AND SYSTEMS", "SIGNALS AND SYSTEMS", 542),
  exam("100028", "MISURE", "MEASUREMENTS", 531, 519),
  exam("100029", "MISURE", "MEASUREMENTS", 508),
  exam("100030", "FONDAMENTI DI CHIMICA PER L'ELETTRONICA", "CHEMISTRY FOR ELECTRONICS", 523),
  exam("100031", "FONDAMENTI DI MISURE", "INTRODUCTION TO MEASUREMENTS", 523),
  exam("100032", "MISURA", "MEASURE", 523),
  exam("100033", "RETI LOGICHE", "DIGITAL LOGIC DESIGN", 531),
  exam("100034", "CAMPI", "FIELDS", 523),
  exam("100035", "CAMPI", "FIELDS", 522),
]
const INDEX = courseIndex(COURSES)
const match = examMatcher(EXAMS, INDEX)
const link = (examCode: string, courseCode: number | null = null) => ({ examCode, courseCode })
/** The codes a title gets, and the level they share. */
const found = (title: string) => {
  const matches = match(title)
  expect(new Set(matches.map(({ confidence }) => confidence)).size, title).toBeLessThan(2)
  return { codes: matches.map(({ examCode }) => examCode).sort(), confidence: matches[0]?.confidence ?? null }
}

describe("canonical words", () => {
  it.each([
    ["Analisi I", "analisi matematica 1"],
    ["Analisi 1", "analisi matematica 1"],
    ["ANALISI MATEMATICA I E GEOMETRIA", "analisi matematica 1 geometria"],
    ["Fond. di Info", "fondamenti informatica"],
    ["Fondamenti d'Informatica", "fondamenti informatica"],
    ["Economia e Organiz. Aziendale", "economia organizzazione aziendale"],
    ["Probabilità e Statistica", "probabilita statistica"],
    ["PROBABILITA' E STATISTICA", "probabilita statistica"],
    ["I sistemi", "sistemi"],
    ["Informatica A", "informatica a"],
    ["Basi di dati e gestione", "basi dati gestione"],
  ])("%s → %s", (text, words) => {
    expect(canonicalWords(text).join(" ")).toBe(words)
  })

  it("compares words with their typos, and numbers and short words as they are", () => {
    expect(similarity("martha", "marhta")).toBeCloseTo(0.961, 3)
    expect(similarity("abc", "xyz")).toBe(0)
    expect(isSameWord("modelling", "modeling")).toBe(true)
    expect(isSameWord("engeneering", "engineering")).toBe(true)
    expect(isSameWord("reti", "rete")).toBe(false)
    expect(isSameWord("1", "2")).toBe(false)
    expect(isSameWord("economia", "ergonomia")).toBe(false)
    expect(canonicalWords(" ~ ")).toEqual([])
  })
})

describe("exam matcher", () => {
  it.each([
    // Equal names under several codes are one group's.
    ["Analisi 1", ["100001", "100002"]],
    ["ANALISI I ~ SAZ-ZZZ", ["100001", "100002"]],
    ["Analisi Matematica 1 A-CM", ["100001", "100002"]],
    ["Analisi 2", ["100003"]],
    ["Mathematical Analysis 1 24/25", ["100001", "100002"]],
    ["Fond. di Info ~ FEI-IMA", ["100006"]],
    ["Economia e Organiz. Aziendale - Sez. B", ["100009"]],
    ["Elettrotecnica - ME~ROT", ["100015"]],
    ["FORMAL METHODS", ["100011"]],
    ["Formal Methods - UIC 545", ["100011"]],
    ["Tecnologia Meccanica e Qualità", ["100019"]],
    // Both the old and the new name of a renamed exam.
    ["Measurement Systems for Industry 4.0", ["100013"]],
    ["Measurement Systems for Industry 5.0", ["100013"]],
    ["MAE - RA - Room Acoustics", ["100012"]],
    ["Room Acoustics [ENG]", ["100012"]],
    ["Probabilità e Statistica Matematica", ["100016"]],
    ["Meccanica (per ing informatica)", ["100010"]],
    // One group for two exams.
    ["Fondamenti di Chimica - Elettrotecnica", ["100014", "100015"]],
    ["Informatica B", ["100018"]],
    ["Chimica Generale", ["100022"]],
    ["Chimica Organica", ["100021"]],
    ["Group Theory", ["100023"]],
    ["Group Theory - Sez. A", ["100023"]],
    ["Group Theory [Matematica] ~ A-L", ["100023"]],
    ["Gruppo Elettrotecnica", ["100015"]],
    ["Gruppo Elettrotecnica - Sez. A", ["100015"]],
    ["Gruppo - Elettrotecnica", ["100015"]],
    ["Elettrotecnica (gruppo)", ["100015"]],
    ["Elettrotecnica [GROUP]", ["100015"]],
    ["Esame: Chimica Organica", ["100021"]],
    ["Analisi 1 - Gruppo", ["100001", "100002"]],
    ["Elettrotecnica - BV", ["100015"]],
    ["ACSO - Architettura dei Calcolatori e Sistemi Operativi", ["100008"]],
    ["S&S - Signals and Systems", ["100027"]],
  ])("is sure of %s", (title, codes) => {
    expect(found(title)).toEqual({ codes, confidence: "exact" })
  })

  it("keeps only the named course's exams, and says which course the group is for", () => {
    // The Bovisa and Cremona courses are two, so the edition names neither.
    expect(match("Fisica Tecnica [Gestionale]")).toMatchObject([
      { examCode: "100004", courseCode: null, confidence: "exact" },
    ])
    // Two regulations of one course are one: the newest code names it.
    expect(match("Analisi 1 [Informatica]")).toMatchObject([
      { examCode: "100001", courseCode: 531, confidence: "exact" },
    ])
    expect(match("Probabilità e Statistica Matematica - INGMTM")).toMatchObject([
      { examCode: "100016", courseCode: 532, confidence: "exact" },
    ])
    expect(match("Fisica Tecnica")).toMatchObject([
      { examCode: "100004", courseCode: null },
      { examCode: "100005", courseCode: null },
    ])
  })

  it.each([
    "Misure [Aut – Info]",
    "Misure [Info/Autom]",
    "Misure (Informatica, Automazione)",
  ])("reads a list of courses: %s", (title) => {
    expect(found(title)).toEqual({ codes: ["100028"], confidence: "exact" })
  })

  it("takes a range in brackets for surnames, not for courses", () => {
    expect(found("Misure [AUT-INF]")).toEqual({ codes: ["100028", "100029"], confidence: "exact" })
    expect(found("Misure [Aut – Zzz]")).toEqual({ codes: ["100028", "100029"], confidence: "exact" })
  })

  it("proposes the named course's own exam when no exam of that name is its", () => {
    expect(match("Fondamenti di Chimica - Elettronici")).toMatchObject([
      { examCode: "100030", courseCode: 523, confidence: "high" },
    ])
    // With the words as they are: "Misura" is another exam.
    expect(found("Misure [Elettronica]")).toEqual({ codes: ["100031"], confidence: "high" })
  })

  it("proposes it whether or not another course has an exam of that name", () => {
    const reti = { examCode: "100033", courseCode: 531, confidence: "high" }
    expect(match("Reti [Informatica]")).toMatchObject([reti])
    const withOther = examMatcher([...EXAMS, exam("100099", "RETI", "NETWORKS", 508)], INDEX)
    expect(withOther("Reti [Informatica]")).toMatchObject([reti])
    expect(match("Reti")).toEqual([])
    // A numeral alone is a year or a part, not an exam: "Analisi II" is Gestionale's.
    expect(match("II [Gestionale]")).toEqual([])
  })

  it("leaves to a person a list with an abbreviation of several courses", () => {
    expect(found("Campi [Info/Elettronica]")).toEqual({ codes: ["100034"], confidence: "exact" })
    expect(found("Campi [Info/Elettro]")).toEqual({ codes: ["100034"], confidence: "exact" })
    expect(found("Campi [Info/Elett]")).toEqual({ codes: ["100034", "100035"], confidence: "high" })
  })

  it("learns which courses a range of surnames is for from the groups with exams", () => {
    expect(["ACSO ~ IM-PJ", "Fisica COS~FR", "ECONOMIA A – CM", "Analisi 1"].map(letterRange)).toEqual([
      "IM-PJ",
      "COS-FR",
      "A-CM",
      null,
    ])
    const sections = learnSections(
      [
        { title: "ACSO ~ A-CM", exams: [link("100008")] },
        { title: "Analisi 1 ~ A-CM", exams: [link("100001")] },
        // Two courses use this one.
        { title: "ACSO ~ E-P", exams: [link("100008")] },
        { title: "Fisica Tecnica ~ E-P", exams: [link("100004")] },
        { title: "Room Acoustics ~ P-Z", exams: [] },
        { title: "Room Acoustics", exams: [link("100012")] },
      ],
      EXAMS,
      INDEX
    )
    expect(sections).toEqual(new Map([["A-CM", new Set([531])]]))
  })

  it("learns only the course that a person chose for a shared exam, under both regulations", () => {
    const learned = (examCode: string, courseCode: number | null) =>
      learnSections([{ title: "Misure ~ A-CM", exams: [link(examCode, courseCode)] }], EXAMS, INDEX).get("A-CM")
    expect(learned("100028", null)).toEqual(new Set([531, 519]))
    expect(learned("100028", 531)).toEqual(new Set([531]))
    expect(learned("100001", 531)).toEqual(new Set([531, 358]))
    // A course that doesn't list the exam, or that the catalogue doesn't have, says nothing.
    expect(learned("100028", 508)).toBeUndefined()
    expect(learned("100028", 9999)).toBeUndefined()
  })

  it("prefers the exams of the courses a range is for, and leaves them to a person", () => {
    const informatica = new Set([531])
    expect(match("Misure ~ A-CM", informatica)).toMatchObject([
      { examCode: "100028", courseCode: null, confidence: "high" },
    ])
    expect(match("Economia ~ A-CM", new Set([531]))).toEqual([])
    // The title's own course wins, and a course without the exam says nothing.
    expect(match("Misure [Ambiente] ~ A-CM", informatica)).toMatchObject([{ examCode: "100029", confidence: "exact" }])
    expect(found("Misure ~ A-CM").codes).toEqual(["100028", "100029"])
    expect(match("Room Acoustics ~ A-CM", informatica)).toMatchObject([{ examCode: "100012", confidence: "exact" }])
  })

  it("leaves to a person a name with something else in it, and a course that doesn't list the exam", () => {
    expect(found("Room Acoustics (materiale vecchio)")).toEqual({ codes: ["100012"], confidence: "high" })
    expect(found("Room Acoustics [Gestionale]")).toEqual({ codes: ["100012"], confidence: "high" })
  })

  it.each([
    ["Elettrotecnica (VENDO)", ["100015"]],
    ["Elettrotecnica - TUTOR", ["100015"]],
    ["Analisi 1 - LIBRI", ["100001", "100002"]],
  ])("leaves to a person capitals that are no acronym of the exam: %s", (title, codes) => {
    expect(found(title)).toEqual({ codes, confidence: "high" })
  })

  it.each([
    ["Tirocinio", "100024"],
    ["Workshop", "100025"],
    ["Prova Finale", "100026"],
    ["Final exam", "100026"],
  ])("leaves to a person an activity every course has: %s", (title, code) => {
    expect(found(title)).toEqual({ codes: [code], confidence: "medium" })
  })

  it("does not take an exam for another one whose name has more words", () => {
    expect(match("Chimica Generale e Organica")).toEqual([])
  })

  it("finds a name with typos or missing words", () => {
    expect(found("Fondamenti di Infromatica")).toEqual({ codes: ["100006"], confidence: "high" })
    expect(found("Organizzazione Aziendale")).toEqual({ codes: ["100009"], confidence: "high" })
    expect(found("Sistemi Operativi")).toEqual({ codes: ["100008"], confidence: "medium" })
  })

  it.each([
    "Gruppo - Algoritmi e principi",
    "Algoritmi e principi (esame)",
  ])("finds a name with missing words next to one that says nothing: %s", (title) => {
    expect(found(title)).toEqual(found("Algoritmi e principi"))
    expect(found(title).codes).toEqual(["100007"])
  })

  it("reads acronyms, unless the title spells another name", () => {
    expect(found("API")).toEqual({ codes: ["100007"], confidence: "medium" })
    expect(found("AXO (ACSO)")).toEqual({ codes: ["100008"], confidence: "medium" })
    expect(found("ACSO ~ IM-PJ")).toEqual({ codes: ["100008"], confidence: "medium" })
    expect(match("API - Paesaggi Interattivi Sonori")).toEqual([])
  })

  it("is never sure of a title that can be a course", () => {
    expect(found("Matematica")).toEqual({ codes: ["100020"], confidence: "medium" })
    expect(match("Polimi Matematica")).toEqual([])
    expect(match("Polimi Gestionale ~ A - C")).toEqual([])
    expect(found("Analisi 1 Polimi")).toEqual({ codes: ["100001", "100002"], confidence: "medium" })
  })

  it.each([
    "",
    "🚀",
    "~",
    "24/25",
    "Case Alloggi",
    "Dungeons & Dragons Polimi",
    "Informatica",
    "test bot",
    "- [",
  ])("finds no exam for %j", (title) => {
    // "Informatica" is a course here and only its sections A and B are exams: never an accepted link.
    for (const { confidence } of match(title)) expect(confidence).toBe("medium")
  })
})

describe("course label crosswalk", () => {
  const I = "didattica.ingegneria-industriale-informazione"
  const crosswalk = (...labels: string[]) =>
    matchCourseLabels(
      labels.map((label, index) => ({ labelId: index + 1, label })),
      COURSES
    ).map(({ labelId, courseCode, campus, confidence }) => [labels[labelId - 1], courseCode, campus, confidence])

  it("links a label to its course under every regulation, with the campus its slug names", () => {
    const leonardo = `${I}.triennale.ingegneria-informatica-leonardo`
    const cremona = `${I}.lt.ingegneria-informatica-cremona`
    expect(crosswalk(leonardo, cremona)).toEqual([
      [leonardo, 531, "Milano Leonardo", "exact"],
      [leonardo, 358, "Milano Leonardo", "exact"],
      [cremona, 531, "Cremona", "exact"],
      [cremona, 358, "Cremona", "exact"],
    ])
  })

  it("tells campuses and levels apart", () => {
    expect(crosswalk(`${I}.triennale.ingegneria-gestionale-cremona`).map(([, code]) => code)).toEqual([528])
    expect(crosswalk(`${I}.triennale.ingegneria-gestionale`).map(([, code]) => code)).toEqual([530, 528])
    expect(crosswalk(`${I}.magistrale.ingegneria-informatica`).map(([, code]) => code)).toEqual([481])
    // No bachelor has this name: the master's is proposed, as less certain.
    expect(crosswalk(`${I}.triennale.music-and-acoustic-engineering`)).toEqual([
      [`${I}.triennale.music-and-acoustic-engineering`, 557, null, "high"],
    ])
  })

  it("lets a cohort label follow its course's label, and matches it when it is alone", () => {
    const course = "didattica.design.triennale.design-della-comunicazione"
    expect(crosswalk(course, `${course}.26-27`).map(([label]) => label)).toEqual([course, course])
    expect(crosswalk(`${course}.26-27`).map(([, code]) => code)).toEqual([1021, 1088])
  })

  it("proposes something for every course label in use", () => {
    const labels = [
      `${I}.triennale.ingegneria-informatica`,
      `${I}.triennale.informatica-online`,
      `${I}.magistrale.computer-science-and-engineering`,
      "didattica.civile.triennale.ingegneria-per-l-ambiente-e-il-territorio",
      "didattica.civile.triennale.ambiente-e-territorio",
      "didattica.civile.triennale.ingegneria-ambientale-e-del-territorio",
      "didattica.auic.ciclo-unico.ingegneria-edile-architettura",
      "didattica.design.magistrale.pssd",
      "didattica.design.magistrale.product-service-system-design",
    ]
    expect(new Set(crosswalk(...labels).map(([label]) => label))).toEqual(new Set(labels))
  })

  it("ignores labels that are not a course's", () => {
    expect(
      crosswalk("didattica", "didattica.design", `${I}.triennale`, "extra.affitti", "leonardo", `${I}.triennale.x.y.z`)
    ).toEqual([])
  })

  it("reads the two languages of a master's name, and the campuses after a bachelor's", () => {
    expect(courseNames("Management Engineering - Ingegneria Gestionale")).toEqual([
      "Management Engineering - Ingegneria Gestionale",
      "Management Engineering",
      "Ingegneria Gestionale",
    ])
    expect(courseNames("Mechanical Engineering - BV,PC")).toEqual(["Mechanical Engineering"])
  })
})
