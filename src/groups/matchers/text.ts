import { normalizeText } from "@/groups/ranking"

/*
 * The words the catalogue matchers compare: a group's title, an exam's or a course's name, a label's slug. Unlike
 * `queryTokens` in ../ranking.ts, which reads what a person types in the search, both sides are canonical here, so that
 * "Fond. di Info", "FONDAMENTI DI INFORMATICA" and "Fondamenti d'Informatica" are the same words.
 */

/** Words that say nothing about which exam or course a name is. */
export const STOP_WORDS = new Set(
  "a ad ai al all alla alle and by con d da dal dall dalla de degli dei del dell della delle di e ed for from gli i il in l la le lo nel nell nella nelle of on per su sul sulla the to with".split(
    " "
  )
)

const ROMAN: Record<string, string> = { i: "1", ii: "2", iii: "3", iv: "4", v: "5" }

/** Abbreviations admins write in titles, with or without the full stop. */
export const ABBREVIATIONS: Record<string, string> = {
  alg: "algebra",
  arch: "architettura",
  autom: "automatica",
  calc: "calcolo",
  econ: "economia",
  elem: "elementi",
  eng: "engineering",
  fis: "fisica",
  fond: "fondamenti",
  geom: "geometria",
  info: "informatica",
  ing: "ingegneria",
  lab: "laboratorio",
  mate: "matematica",
  mecc: "meccanica",
  mgmt: "management",
  num: "numerico",
  org: "organizzazione",
  organiz: "organizzazione",
  prob: "probabilita",
  sist: "sistemi",
  stat: "statistica",
  tecn: "tecnologie",
}

/** Every word of a text in its canonical form, stop words left out. Numerals are arabic: `Analisi I` is `Analisi 1`. */
export function canonicalWords(text: string): string[] {
  const raw = normalizeText(text).split(" ").filter(Boolean)
  const words: string[] = []
  raw.forEach((word, index) => {
    // "i" is a stop word ("i sistemi") except where a numeral can be: after another word, at the end or before a stop
    // word ("Analisi I", "Analisi I e Geometria").
    const next = raw[index + 1]
    const numeral = Object.hasOwn(ROMAN, word) ? ROMAN[word] : undefined
    if (numeral && (word !== "i" || (index > 0 && (next === undefined || STOP_WORDS.has(next))))) {
      words.push(numeral)
      return
    }
    // A letter at the end is a section or a version of the exam: "Informatica A".
    if (STOP_WORDS.has(word) && !(word.length === 1 && index > 0 && next === undefined)) return
    words.push(Object.hasOwn(ABBREVIATIONS, word) ? ABBREVIATIONS[word] : word)
  })
  // The catalogue writes "Analisi matematica 1" and, in some courses, "Analisi II".
  return words.flatMap((word, index) =>
    word === "analisi" && /^\d$/.test(words[index + 1] ?? "") ? [word, "matematica"] : [word]
  )
}

/** The first letters of a name's words, its numerals written out: "Fisica Tecnica 1" is `ft1`. */
export const initials = (words: readonly string[]) => words.map((word) => word[0]).join("")

/** Jaro-Winkler similarity, 0 to 1. Kept in memory rather than `pg_trgm`: a run compares a few hundred titles. */
export function similarity(a: string, b: string): number {
  if (a === b) return 1
  const reach = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1)
  const taken = new Array<boolean>(b.length).fill(false)
  const matchedA: string[] = []
  for (let i = 0; i < a.length; i++) {
    for (let j = Math.max(0, i - reach); j <= Math.min(b.length - 1, i + reach); j++) {
      if (taken[j] || a[i] !== b[j]) continue
      taken[j] = true
      matchedA.push(a[i])
      break
    }
  }
  const matches = matchedA.length
  if (matches === 0) return 0
  const matchedB = [...b].filter((_, j) => taken[j])
  const transpositions = matchedA.filter((char, i) => char !== matchedB[i]).length / 2
  const jaro = (matches / a.length + matches / b.length + (matches - transpositions) / matches) / 3
  let prefix = 0
  while (prefix < 4 && prefix < a.length && a[prefix] === b[prefix]) prefix++
  return jaro + prefix * 0.1 * (1 - jaro)
}

/** From this similarity on, two words are the same one with a typo or another ending. */
export const SAME_WORD = 0.92

/** Whether two words are the same but for a typo. Numbers and short words must be equal: `1` is not `2`. */
export function isSameWord(a: string, b: string): boolean {
  if (a === b) return true
  if (a.length < 5 || b.length < 5 || /\d/.test(a) || /\d/.test(b)) return false
  return similarity(a, b) >= SAME_WORD
}
