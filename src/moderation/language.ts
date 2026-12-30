/** What moderators read without help. */
const READ = ["it", "en"]
/** How far another language must be ahead of Italian and English: slang and short texts score close to many. */
const LEAD = 0.05

/**
 * Two letters in a row, since a lone Cyrillic "а" is a disguised Latin one. Four in Greek, where "αβ" and "μΩ" are
 * formulas.
 */
const OTHER_SCRIPT = /(?:(?![\p{Script=Latin}\p{Script=Greek}])\p{L}\p{M}*){2}|(?:\p{Script=Greek}\p{M}*){4}/u
const NOT_WORDS = /https?:\/\/\S+|\b(?:www\.|t\.me\/)\S+|[@#/]\w+/giu

/** Whether a language, as a BCP 47 tag, is one moderators read. */
export function isRead(language: string): boolean {
  return READ.includes(language.toLowerCase().split("-")[0] ?? "")
}

/**
 * Whether a message is in neither Italian nor English, decided here, without sending it anywhere. Two words is the
 * least it judges in Latin letters: "ahahah" and "boh" look like any language.
 */
export async function isForeign(text: string): Promise<boolean> {
  // Lettering such as "𝐅𝐫𝐞𝐞" becomes plain letters.
  const words = text.normalize("NFKC").replace(NOT_WORDS, " ")
  if (OTHER_SCRIPT.test(words)) return true
  if ((words.match(/\p{L}{3,}/gu) ?? []).length < 2) return false
  // Loaded at the first message: its data takes some megabytes.
  const { eld } = await import("eld/small")
  const scores = eld.detect(words).getScores()
  const read = Math.max(...READ.map((language) => scores[language] ?? 0))
  return Math.max(0, ...Object.values(scores)) - read > LEAD
}
