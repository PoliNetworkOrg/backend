import type { CatalogueCourse } from "@/groups/matchers/courses"
import { CAMPUSES } from "@/groups/matchers/courses"
import type { CatalogueExam } from "@/groups/matchers/exams"
import { ABBREVIATIONS, canonicalWords, initials, STOP_WORDS } from "@/groups/matchers/text"
import { type GroupPlatform, normalizeText, withoutYears } from "@/groups/ranking"

/*
 * Which titles may leave for the model's provider (README.md, "Language model pass"). It fails closed: a title goes
 * only when every word of it is known not to be a person's name, so one that nobody thought of keeps its group here.
 */

export type SkipReason =
  /** The maintainer's list names it. */
  | "denylist"
  /** It names a teacher, an account, a link or a phone number. */
  | "contact"
  /** It has a word that is not in the catalogue, so it can be a name. */
  | "unknown-word"

/** The words that come before a person's name. Next to one, even a word of the catalogue can be a surname. */
const PERSON_TITLES = new Set(
  "docente docenti dott dottor dottore dottoressa dr esercitatore esercitatrice mr mrs ms prof professor professore professoressa professoresse professori proff sig signor signora tutor".split(
    " "
  )
)
const CONTACT = /@|:\/\/|\bt\.me\b|\bwa\.me\b|\bwww\./i
/** A phone number has more digits than a title without its years. */
const MAX_DIGITS = 6

/** Words of groups' titles that the catalogue may not have, none of them a name. Add only such words. */
const GENERAL_WORDS =
  "anno anni appunti bachelor bsc chat corsi corso esame esami exam exams generale group gruppi gruppo info laurea libri lm lmcu lt magistrale magistrali master materiale matricola matricole milano msc online poli polimi polinetwork politecnico primo progetti progetto quarto quinto scaglione section secondo semestre sezione sez studenti students terzo triennale triennali university year"

/** One line of the denylist: a group (`tg:-100123`, `wa:12`), or words that a title must not contain. */
export function parseDenylist(text: string): { groups: ReadonlySet<string>; words: readonly string[] } {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
  const isGroup = (line: string) => /^(?:tg|wa):-?\d+$/.test(line)
  const words = lines.filter((line) => !isGroup(line)).map(normalizeText)
  // A line that says nothing must not look as if it did.
  if (words.includes("")) throw new Error("The denylist has a line without letters or digits")
  return { groups: new Set(lines.filter(isGroup)), words }
}
export type Denylist = ReturnType<typeof parseDenylist>
export const NO_DENYLIST: Denylist = { groups: new Set(), words: [] }

export type TitleFilter = (group: { platform: GroupPlatform; groupId: number; title: string }) => SkipReason | null

export function titleFilter(
  catalogue: { exams: readonly CatalogueExam[]; courses: readonly CatalogueCourse[] },
  denylist: Denylist
): TitleFilter {
  const names = [
    ...catalogue.exams.flatMap(({ nameIt, nameEn }) => [nameIt, nameEn]),
    ...catalogue.courses.map(({ name }) => name),
  ]
  const known = new Set(
    [...names, GENERAL_WORDS, ...Object.keys(ABBREVIATIONS), ...Object.keys(CAMPUSES)].flatMap((text) =>
      normalizeText(text).split(" ")
    )
  )
  const acronyms = new Set(names.map((name) => initials(canonicalWords(name))).filter((acronym) => acronym.length >= 3))

  return ({ platform, groupId, title }) => {
    const plain = ` ${normalizeText(title)} `
    if (denylist.groups.has(`${platform}:${groupId}`) || denylist.words.some((words) => plain.includes(` ${words} `)))
      return "denylist"
    const words = title.normalize("NFKC").match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
    if (
      CONTACT.test(title) ||
      (withoutYears(title).match(/\p{N}/gu)?.length ?? 0) > MAX_DIGITS ||
      words.some((word) => PERSON_TITLES.has(normalizeText(word)))
    )
      return "contact"

    let meaningful = false
    let short = false
    for (const word of words) {
      const normal = normalizeText(word)
      // One Latin letter is a section ("Economia A"); one Chinese character can be a whole surname.
      if (/^\d+$/.test(normal) || /^[a-z]$/.test(normal) || STOP_WORDS.has(normal)) continue
      if (known.has(normal) || (word === word.toUpperCase() && acronyms.has(normal))) meaningful = true
      // A section ("PJ-ZZZ") or an acronym. A surname can be as short, so it needs a word that is known next to it.
      else if (/^[A-Z]{2,3}$/.test(word)) short = true
      else return "unknown-word"
    }
    return short && !meaningful ? "unknown-word" : null
  }
}
