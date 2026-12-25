/** The Microsoft 365 group every socio is in. The regulations' notices go there too. */
export const SOCI_GROUP_MAILBOX = "soci@polinetwork.org"

/** The email's id in the outbox, which lets a season send it once. */
export const greetingsId = (season: number) => `greetings:${season}`

/**
 * The December of the holiday season `day` (`YYYY-MM-DD`) falls in, or `null` outside it: 24 December to 6 January, so
 * 3 January 2027 is still the season of 2026.
 */
export function greetingsSeason(day: string): number | null {
  const year = Number(day.slice(0, 4))
  const monthDay = day.slice(5)
  if (monthDay >= "12-24") return year
  if (monthDay <= "01-06") return year - 1
  return null
}
