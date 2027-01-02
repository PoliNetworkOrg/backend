import Anthropic from "@anthropic-ai/sdk"
import { describe, expect, it } from "vitest"
import type { CourseTarget } from "@/groups/matchers/course-titles"
import { type CatalogueCourse, courseIndex } from "@/groups/matchers/courses"
import type { CatalogueExam } from "@/groups/matchers/exams"
import { type Answer, anthropicModel, fakeModel, modelFromEnv } from "../scripts/group-suggestions/model"
import { candidateIndex, type Group, readAnswers } from "../scripts/group-suggestions/questions"
import { NO_DENYLIST, parseDenylist, titleFilter } from "../scripts/group-suggestions/title-filter"

const course = (courseCode: number, name: string, regulation = "96/23"): CatalogueCourse => ({
  courseCode,
  name,
  level: "bachelor",
  campuses: ["Milano Leonardo"],
  regulation,
})
const COURSES = [
  course(531, "Ingegneria Informatica"),
  course(358, "Ingegneria Informatica", "270"),
  course(530, "Ingegneria Gestionale"),
]
const exam = (examCode: string, nameIt: string, nameEn: string, ...courseCodes: number[]): CatalogueExam => ({
  examCode,
  nameIt,
  nameEn,
  courseCodes,
})
const EXAMS = [
  exam("100001", "FISICA TECNICA", "THERMODYNAMICS", 530),
  exam("100002", "FISICA TECNICA", "APPLIED PHYSICS", 531, 358),
  exam("100003", "ECONOMIA E ORGANIZZAZIONE AZIENDALE", "BUSINESS ECONOMICS", 531),
  exam("100004", "ARCHITETTURA DEI CALCOLATORI E SISTEMI OPERATIVI", "COMPUTER ARCHITECTURES", 531),
  exam("100005", "MEASUREMENT SYSTEMS FOR INDUSTRY 4.0", "MEASUREMENT SYSTEMS FOR INDUSTRY 4.0", 531),
  ...Array.from({ length: 16 }, (_, i) => exam(`2000${10 + i}`, "TIROCINIO", "INTERNSHIP", 531)),
]
const INFO = "didattica.3i.triennale.ingegneria-informatica-leonardo"
const TARGET: CourseTarget = {
  path: INFO,
  level: "bachelor",
  courseCodes: new Set([531, 358]),
  campus: "Milano Leonardo",
  online: false,
  confirmed: true,
}
/** No course of the catalogue is linked to it, so it can say anything. */
const UNMAPPED = "didattica.3i.triennale.mario-rossi"
const index = courseIndex(COURSES)
const candidates = candidateIndex({
  exams: EXAMS,
  courses: COURSES,
  targets: [TARGET, { ...TARGET, path: UNMAPPED, courseCodes: new Set() }],
  known: new Set([INFO, `${INFO}.24-25`, UNMAPPED]),
  index,
})
const FISICA = "exam:fisica tecnica"
const group = (title: string, labels: string[] = []): Group => ({
  platform: "tg",
  groupId: -100_555_777,
  title,
  labels,
})
const ask = (title: string, keys: string[], refused: string[] = []) =>
  candidates.question(group(title), keys, new Set(refused))
const answer = (value: string, kind: Answer["kind"] = "exam", id = 1): Answer => ({
  id,
  kind,
  value,
  confidence: "high",
  reason: "Same  exam,\nrenamed",
})

describe("the title filter", () => {
  const filter = titleFilter({ exams: EXAMS, courses: COURSES }, NO_DENYLIST)
  const reasonOf = (title: string) => filter(group(title))

  it.each([
    "Measurement Systems for Industry 5.0",
    "Economia PJ-ZZZ",
    "AXO (ACSO)",
    "ACSO",
    "Fond. di Economia [ENG] 24/25 25/26",
    "Polimi Informatica Leonardo 📚",
    "ORGANIZZAZIONE AZIENDALE B",
    "Economia A",
  ])("lets %s go", (title) => expect(reasonOf(title)).toBeNull())

  it.each([
    "Mario Rossi",
    "MARIO ROSSI",
    "Economia Rossi",
    "economia rossi",
    "Economia (Bianchi) 24/25",
    // Two short words in capitals are a name as well as an acronym.
    "WU LEI",
    "AXO",
    // Not the Latin alphabet: nobody can say here what it is.
    "Экономика",
    "Economia 李",
    "王",
    "Economìa Müller",
  ])("keeps %s, which can be a name", (title) => expect(reasonOf(title)).toBe("unknown-word"))

  it.each([
    "Economia Prof. Fisica",
    "Economia - Docente Tecnica",
    "Economia @economia",
    "Economia t.me/economia",
    "Economia 333 123 4567",
  ])("keeps %s, which names a person or a contact", (title) => expect(reasonOf(title)).toBe("contact"))

  it("keeps what the denylist names, by group or by words", () => {
    const denied = titleFilter(
      { exams: EXAMS, courses: COURSES },
      parseDenylist("# reviewed today\n\ntg:-100555777\nFisica Técnica\n")
    )
    expect(denied({ platform: "tg", groupId: -100_555_777, title: "Economia" })).toBe("denylist")
    expect(denied({ platform: "wa", groupId: 1, title: "Gruppo FISICA tecnica" })).toBe("denylist")
    // Whole words only.
    expect(denied({ platform: "wa", groupId: 1, title: "Economia" })).toBeNull()
    expect(() => parseDenylist("Fisica\n---")).toThrow("without letters")
  })
})

describe("the candidates", () => {
  it("are one per exam name, with every code but the activities that all courses have", () => {
    const { exams } = ask("Fisica", [FISICA, FISICA, "exam:tirocinio"])
    expect(exams).toHaveLength(1)
    expect(exams[0]).toMatchObject({ value: "100001", nameIt: "FISICA TECNICA" })
    expect(exams[0].courses).toEqual(["Ingegneria Gestionale", "Ingegneria Informatica"])
    expect(candidates.names.some(({ key }) => key === "exam:tirocinio")).toBe(false)
  })

  it("leave out what a person refused for the group", () => {
    expect(ask("Fisica", [FISICA], ["exam|100001"]).exams[0].value).toBe("100002")
    expect(ask("Fisica", [FISICA], ["exam|100001", "exam|100002"]).exams).toEqual([])
    expect(ask("Informatici", [`label:${INFO}`], [`label|${INFO}`]).labels).toEqual([])
  })

  it("include a cohort's label only when the title names its year and the label exists", () => {
    const labelsOf = (title: string) => ask(title, [`label:${INFO}`]).labels.map(({ value }) => value)
    expect(labelsOf("Informatici")).toEqual([INFO])
    expect(labelsOf("Informatici 24/25")).toEqual([INFO, `${INFO}.24-25`])
    expect(labelsOf("Informatici 25/26")).toEqual([INFO])
  })

  it("never include a course label without a course, whose text nothing vouches for", () => {
    expect(ask("Informatici", [`label:${UNMAPPED}`]).labels).toEqual([])
    expect(candidates.names.some(({ key }) => key.includes("rossi"))).toBe(false)
  })

  it("include what an acronym stands for, and compare the words without years and sections", () => {
    expect(candidates.byAcronym("AXO (ACSO)")).toEqual(["exam:architettura calcolatori sistemi operativi"])
    expect(candidates.textOf("Fond. di Economia 24/25 ~ PJ-ZZZ")).toBe("fondamenti economia")
    expect(candidates.textOf("📚")).toBeNull()
  })
})

describe("the answers", () => {
  const statuses = (questions: Parameters<typeof readAnswers>[0], answers: Answer[]) =>
    readAnswers(questions, answers, index).map(({ status }) => status)

  it("become a proposal for every code of the exam, or for the course that the title names", () => {
    const proposals = (title: string) => {
      const [outcome] = readAnswers([ask(title, [FISICA])], [answer("100001")], index)
      if (outcome.status !== "proposed") throw new Error(outcome.status)
      return outcome.proposals
    }
    expect(proposals("Fisica Tec.")).toMatchObject([
      { kind: "exam", value: "100001", courseCode: null, confidence: "high", reason: "Same exam, renamed" },
      { kind: "exam", value: "100002", courseCode: null },
    ])
    expect(proposals("Fisica [Informatica]").map(({ value, courseCode }) => [value, courseCode])).toEqual([
      ["100002", 531],
    ])
  })

  it("tell apart two names that start with the same code, as an exam that was renamed", () => {
    const renamed = candidateIndex({
      exams: [
        exam("100001", "ECONOMIA AZIENDALE", "ECONOMIA AZIENDALE"),
        exam("100001", "ECONOMIA INDUSTRIALE", "ECONOMIA INDUSTRIALE"),
        exam("100002", "ECONOMIA AZIENDALE", "ECONOMIA AZIENDALE"),
        exam("100003", "ECONOMIA INDUSTRIALE", "ECONOMIA INDUSTRIALE"),
      ],
      courses: COURSES,
      targets: [],
      known: new Set(),
      index,
    })
    const keys = ["exam:economia aziendale", "exam:economia industriale"]
    const question = renamed.question(group("Economia"), keys, new Set())
    expect(question.exams.map(({ value }) => value)).toEqual(["100001", "100001#2"])
    const codes = (value: string) =>
      readAnswers([question], [answer(value)], index).flatMap((outcome) =>
        outcome.status === "proposed" ? outcome.proposals.map((proposal) => proposal.value) : []
      )
    expect(codes("100001")).toEqual(["100001", "100002"])
    expect(codes("100001#2")).toEqual(["100001", "100003"])
  })

  it("are dropped when they are not a candidate of that group", () => {
    const fisica = ask("Fisica", [FISICA])
    const info = ask("Informatici", [`label:${INFO}`])
    // Codes and labels that don't exist, that exist but weren't offered, and the right value of the wrong kind.
    for (const wrong of [answer("999999"), answer("100003"), answer(""), answer("100001", "label")])
      expect(statuses([fisica], [wrong])).toEqual(["invalid"])
    expect(statuses([info], [answer(`${INFO}.25-26`, "label")])).toEqual(["invalid"])
    // The first group's candidate, given for the second one.
    expect(statuses([fisica, info], [answer("100001", "exam", 2)])).toEqual(["unanswered", "invalid"])
    expect(statuses([info], [answer(INFO, "label"), answer("", "none")])).toEqual(["proposed"])
  })

  it("can be none", () => {
    expect(readAnswers([ask("Fisica", [FISICA])], [answer("", "none")], index)).toMatchObject([
      { status: "none", reason: "Same exam, renamed" },
    ])
  })
})

describe("the model", () => {
  const questions = [
    candidates.question(group("Fisica", ["leonardo", "rappresentante-mario-rossi"]), [FISICA], new Set()),
    ask("Informatici 24/25", [`label:${INFO}`]),
  ]
  /** A client whose network is this function, so nothing leaves the test. */
  const withReply = (body: object, status = 200) => {
    const sent: string[] = []
    const client = new Anthropic({
      apiKey: "test-key",
      maxRetries: 0,
      fetch: async (_url, init) => {
        sent.push(String(init?.body))
        return Response.json(body, { status })
      },
    })
    return { sent, model: anthropicModel({ apiKey: "test-key", model: "test-model", effort: "low", client }) }
  }
  const message = (text: string, stop_reason = "end_turn") => ({
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "test-model",
    content: [{ type: "text", text }],
    stop_reason,
    usage: { input_tokens: 90, cache_read_input_tokens: 10, output_tokens: 20 },
  })
  const answers = [answer("100001")]

  it("sends exactly the payload that is shown for review", async () => {
    const { sent, model } = withReply(message(JSON.stringify({ answers })))
    expect(await model.ask(questions)).toEqual({ answers, usage: { inputTokens: 100, outputTokens: 20 } })
    expect(sent.map((body) => JSON.parse(body))).toEqual([JSON.parse(JSON.stringify(model.payload(questions)))])
  })

  it("sends titles, labels from the fixed lists and catalogue names, and nothing else of a group", () => {
    const payload = fakeModel().payload(questions) as { messages: { content: string }[] }
    const { groups } = JSON.parse(payload.messages[0].content)
    expect(groups).toEqual([
      {
        id: 1,
        title: "Fisica",
        labels: ["leonardo"],
        exams: [
          {
            value: "100001",
            name: "FISICA TECNICA",
            english: "THERMODYNAMICS",
            courses: ["Ingegneria Gestionale", "Ingegneria Informatica"],
          },
        ],
        courses: [],
      },
      {
        id: 2,
        title: "Informatici 24/25",
        labels: [],
        exams: [],
        courses: [INFO, `${INFO}.24-25`].map((value) => ({ value, course: "Ingegneria Informatica" })),
      },
    ])
    expect(JSON.stringify(payload)).not.toMatch(/555777|rossi/)
  })

  it("has no answers when it refuses, is cut short or writes something else, but counts the tokens", async () => {
    for (const [body, failed] of [
      [message("", "refusal"), "the model stopped with refusal"],
      [message('{"answers":[', "max_tokens"), "the model stopped with max_tokens"],
      [message('{"answers":[{"id":1}]}'), "the answer can't be read"],
      [message("Sure!"), "the answer can't be read"],
    ] as const)
      expect(await withReply(body).model.ask(questions)).toEqual({
        answers: [],
        usage: { inputTokens: 100, outputTokens: 20 },
        failed,
      })
  })

  it("is configured by the environment, without ever showing a value", () => {
    const KEY = "sk-secret"
    expect(() => modelFromEnv({}, "dry-run")).toThrow("GROUPS_LLM_MODEL")
    expect(() => modelFromEnv({ GROUPS_LLM_MODEL: "m", GROUPS_LLM_API_KEY: "" }, "dry-run")).toThrow(
      "GROUPS_LLM_API_KEY"
    )
    expect(modelFromEnv({ GROUPS_LLM_MODEL: "m" }, "print-payload").model).toBe("m")
    expect(modelFromEnv({ GROUPS_LLM_MODEL: "m", GROUPS_LLM_API_KEY: KEY }, "write").provider).toBe("anthropic")
    expect(() => modelFromEnv({ GROUPS_LLM_PROVIDER: KEY }, "write")).toThrow(/^Invalid GROUPS_LLM_PROVIDER$/)
    // The fake one would fill the queue with noise.
    expect(modelFromEnv({ GROUPS_LLM_PROVIDER: "fake" }, "dry-run").provider).toBe("fake")
    expect(() => modelFromEnv({ GROUPS_LLM_PROVIDER: "fake" }, "write")).toThrow("--dry-run")
  })
})
