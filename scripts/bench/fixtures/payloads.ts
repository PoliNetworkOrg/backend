import { messageContext, tgMessagesCipher } from "@/utils/messages"
import { encryptUser } from "@/utils/users"

/**
 * Synthetic rows for the payload budgets (tests/bench-budgets.test.ts), shaped as each table returns them. Sizes come
 * from payload-budgets.json. No real names, links or messages.
 */
const LEVELS = ["bachelor", "master", "single-cycle"] as const
const SCHOOLS = ["auic", "icat", "3i", "design"] as const
const at = new Date("2026-12-01T00:00:00Z")

export const courses = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    code: 1000 + i,
    name: `Corso di laurea sintetico ${i + 1}`,
    level: LEVELS[i % LEVELS.length],
    school: SCHOOLS[i % SCHOOLS.length],
    regulation: i % 2 ? "270" : "96/23",
    campuses: i % 3 ? ["MI"] : ["MI", "CO"],
    languages: i % 2 ? ["it"] : ["en"],
    activeYears: [1, 2, 3],
    degreeClass: "L-8",
    active: i % 10 !== 0,
    academicYear: 2026,
  }))

/** Joined rows of `tg_messages` and `tg_groups`, as the history query returns them. */
export const history = (n: number) =>
  Array.from({ length: n }, (_, i) => {
    const row = { chatId: -1 - (i % 5), messageId: i + 1, authorId: 1, timestamp: new Date(at.getTime() - i * 60_000) }
    return {
      messages: { ...row, message: tgMessagesCipher.encrypt("x".repeat(80), messageContext(row)), createdAt: at },
      groups: {
        telegramId: row.chatId,
        title: `Lab ${-row.chatId}`,
        link: `https://example.test/${-row.chatId}`,
        tag: null,
        hide: false,
      },
    }
  })

export const users = (n: number) =>
  Promise.all(
    Array.from({ length: n }, async (_, i) => ({
      ...(await encryptUser({
        id: i + 1,
        firstName: "Sample",
        lastName: "Student",
        username: `sample_${i + 1}`,
        isBot: false,
        langCode: "it",
      })),
      createdAt: at,
      updatedAt: at,
    }))
  )

/** Candidate rows of the search query, before ranking. */
export const searchCandidates = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    type: i % 3 ? "tg" : "wa",
    title: `Ingegneria Informatica ${i + 1}`,
    tag: null,
    link: `https://example.test/${i + 1}`,
    hide: false,
    labels: [`lab-course-${(i % 7) + 1}`],
    similarity: 0.5,
    search_title: `ingegneria informatica ${i + 1}`,
    search_other_words: [],
  }))
