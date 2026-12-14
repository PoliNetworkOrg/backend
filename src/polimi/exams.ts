import { type HTMLElement, parse } from "node-html-parser"
import { z } from "zod"
import { clean, intArray, literal, textArray } from "./manifesti"

/**
 * Parses the exams of Politecnico's manifesti: one course track's page
 * (`ManifestoPublic.do?aa=…&k_cf=…&k_corso_la=…&k_indir=…&ac_ins=0&lang=IT|EN`) lists its exams by study year and in
 * elective groups. Pure functions over the HTML, like `manifesti.ts` for the courses, so the import script and the
 * tests share them. The tables they fill are described in `src/db/schema/polimi/index.ts`.
 */

export const MANIFESTO_URL = "https://onlineservices.polimi.it/manifesti/manifesti/controller/ManifestoPublic.do"

/**
 * The track AUIC and Design manifesti offer besides the course's own tracks ("*** - Non diversificato"): their later
 * years and electives can be listed only there.
 */
export const UNDIVERSIFIED_TRACK = "***"

/** When an exam is taught: the first or second semester, or one of three trimesters. */
export const PERIODS = ["S1", "S2", "T1", "T2", "T3"] as const
export type Period = (typeof PERIODS)[number]

/** The URL of one track's manifesto, every study year at once (`ac_ins=0`). */
export function manifestoUrl(page: {
  academicYear: number
  school: string
  courseCode: number
  trackCode: string
  lang: ManifestoLanguage
}) {
  const params = new URLSearchParams({
    aa: String(page.academicYear),
    k_cf: page.school,
    k_corso_la: String(page.courseCode),
    k_indir: page.trackCode,
    ac_ins: "0",
    lang: page.lang,
  })
  return `${MANIFESTO_URL}?${params}`
}

export type ManifestoLanguage = "IT" | "EN"

/** A track as the course page (`MostraIndirizziPublic.do`) or a manifesto's track select lists it. */
export type ListedTrack = { trackCode: string; name: string }

/** An exam's row in a year table or a group. */
export type ManifestoRow = {
  /** Six digits, with its leading zero. */
  examCode: string
  /** The innermost link's text only: notes ("Insegnamento a numero chiuso") share the cell, or the outer link. */
  name: string
  /** "Num Sez": how many sections the exam is split into, when the page says (AUIC's labs). */
  sections: number | null
  /** From the flags: `it`, `en`, `es`, `de`, `no`. Empty when the page says "--". */
  languages: string[]
  /** "MI", "BV", "CR", "LC", "PC"…, or null for "--". */
  campus: string | null
  /** The page's "Tipo": M (single subject), I (integrated), L (lab), T (internship), V (final exam), U… */
  type: string | null
  /** When it's taught: a semester or a trimester, or null for a whole-year exam ("Annuale"). */
  period: Period | null
  cfu: number
  /**
   * In a year table, one of several alternatives that share a "CFU Gruppo" total: the page's "(Grp. Opz.)" blocks,
   * blocks that also offer elective groups, and blocks whose total is less than their exams' CFU. A block needs two
   * different exams (or an exam and a group) to be a choice: one exam listed once per period or section is one exam
   * to take, whichever row the student picks. Always false in a group.
   */
  optional: boolean
}

/** A year table's "Insegnamenti a scelta dal Gruppo X" row: the students of that year choose from group X. */
export type ManifestoGroupRef = { groupCode: string; groupId: number }

export type ManifestoSection =
  | { kind: "year"; studyYear: number; rows: ManifestoRow[]; groups: ManifestoGroupRef[] }
  /** "Insegnamenti del Gruppo X". `groupId` is Polimi's `idGruppo`, shared by every track and course that lists it. */
  | { kind: "group"; groupCode: string; groupId: number; rows: ManifestoRow[] }

export type Manifesto = {
  academicYear: number
  courseCode: number
  track: ListedTrack
  lang: ManifestoLanguage
  sections: ManifestoSection[]
}

/** The section's key in a page, the same in both languages: `year:2` or `group:TABA`. */
export const sectionKey = (section: { kind: "year"; studyYear: number } | { kind: "group"; groupCode: string }) =>
  section.kind === "year" ? `year:${section.studyYear}` : `group:${section.groupCode}`

/**
 * The tracks a course page (`MostraIndirizziPublic.do`) lists, in its order. It leaves out the undiversified track
 * ({@link UNDIVERSIFIED_TRACK}): see {@link offersUndiversifiedTrack}.
 */
export function parseTrackList(html: string): ListedTrack[] {
  const tracks: ListedTrack[] = []
  for (const row of parse(html).querySelectorAll("tr")) {
    const cells = row.querySelectorAll(":scope > td")
    const link = cells[0]?.querySelector("a")
    const trackCode = link && new URL(link.getAttribute("href") ?? "", MANIFESTO_URL).searchParams.get("k_indir")
    if (!trackCode || clean(link.text) !== trackCode) continue
    const name = clean(cells[1]?.text ?? "")
    if (!name) throw new Error(`Track ${trackCode} has no name`)
    if (!tracks.some((t) => t.trackCode === trackCode)) tracks.push({ trackCode, name })
  }
  return tracks
}

/** Every track in a manifesto page's track select, the undiversified one included when the course offers it. */
export function parseTrackOptions(html: string): ListedTrack[] {
  const select = selectElement(html, "k_indir")
  if (select) return select.querySelectorAll("option").map(trackOption)
  const only = singleTrack(html)
  if (!only) throw new Error("The page has no track select")
  return [only]
}

/**
 * The track of a course that has only one: its page has no track select, but the track's code and name followed by a
 * hidden field (`N1L - Ingegneria Chimica<br/><input type="hidden" name="k_indir" value="N1L">`).
 */
function singleTrack(html: string): ListedTrack | null {
  const match = html.match(/([^<>]*)<br\s*\/?>\s*<input\s+type="hidden"\s+name="k_indir"\s+value="([^"]*)"/i)
  if (!match) return null
  const trackCode = match[2] ?? ""
  const name = clean(parse(match[1] ?? "").text).replace(`${trackCode} - `, "")
  if (!trackCode || !name) throw new Error(`Unreadable track: ${match[0]}`)
  return { trackCode, name }
}

/**
 * A select of the page's search form, parsed on its own: the cell around the track select has attributes without a
 * space between them (`colspan='1'width='55%'`), which loses the select when the whole page is parsed.
 */
function selectElement(html: string, name: string) {
  const source = html.match(new RegExp(`<select[^>]*name="${name}"[^>]*>[\\s\\S]*?</select>`, "i"))?.[0]
  return source ? parse(source).querySelector("select") : null
}

function trackOption(option: HTMLElement): ListedTrack {
  const trackCode = option.getAttribute("value") ?? ""
  // "DC - Digital Construction", "*** - Non diversificato"
  const name = clean(option.text).replace(`${trackCode} - `, "")
  if (!trackCode || !name) throw new Error(`Unreadable track option: ${option.outerHTML}`)
  return { trackCode, name }
}

/** Whether the manifesto's track select offers the undiversified track, which the course page doesn't list. */
export const offersUndiversifiedTrack = (html: string) =>
  parseTrackOptions(html).some((track) => track.trackCode === UNDIVERSIFIED_TRACK)

const YEAR_TITLE = /^(\d+)\s*(?:o\s*Anno|(?:st|nd|rd|th)\s+Year)$/i
const GROUP_TITLE = /^(?:Insegnamenti del Gruppo|Courses of the Group)\s+(.+)$/i
const GROUP_REF = /^(?:Insegnamenti a scelta dal|Courses to be chosen from)\s+(?:Gruppo|Group)\s+(.+)$/i
/** An exam's detail link: the name cell's, and the empty cart link in the "Orario" cell. */
const DETAIL_LINK = 'a[href*="EVN_DETTAGLIO_RIGA_MANIFESTO"]'
const FLAGS: Record<string, string> = { it: "it", gb: "en", en: "en", es: "es", de: "de", no: "no" }

/**
 * One track's manifesto page, in Italian or English. A page that isn't whole is refused: its year tables must be the
 * study years its search form offers, and it must end with `</html>`.
 */
export function parseManifesto(html: string): Manifesto {
  const root = parse(html)
  const selected = (name: string) => selectElement(html, name)?.querySelector("option[selected]")
  const academicYear = Number(selected("aa")?.getAttribute("value"))
  const courseCode = Number(selected("k_corso_la")?.getAttribute("value"))
  const trackOptionElement = selected("k_indir")
  // A course with one track has no track select: see singleTrack.
  const track = trackOptionElement ? trackOption(trackOptionElement) : singleTrack(html)
  // The page sets it more than once; the last one is the page's language.
  const lang = [...html.matchAll(/jaf_js_LANG\s*=\s*'(\w+)'/g)].at(-1)?.[1]
  if (!Number.isInteger(academicYear) || !Number.isInteger(courseCode) || !track)
    throw new Error("The page isn't a track's manifesto: no academic year, course or track selected")
  if (lang !== "IT" && lang !== "EN") throw new Error(`Unknown manifesto language: ${lang}`)

  const sections: ManifestoSection[] = []
  for (const titleCell of root.querySelectorAll("td.TitleInfoCard")) {
    const title = clean(titleCell.text)
    const year = title.match(YEAR_TITLE)
    const group = title.match(GROUP_TITLE)
    const titleTable = titleCell.closest("table")
    const table = titleTable?.nextElementSibling
    if (!year && !group) {
      // The legend, the general information, the interdisciplinary programmes. A table of exams under a title we
      // don't know would be lost: better to stop.
      const rows = table?.tagName === "TABLE" ? table.querySelectorAll("tr") : []
      if (rows.some((tr) => /^\d{6}$/.test(clean(tr.querySelector("td")?.text ?? ""))))
        throw new Error(`${track.trackCode}: exams under an unknown title "${title}"`)
      continue
    }
    if (!titleTable || table?.tagName !== "TABLE") throw new Error(`No table after "${title}"`)
    const where = `${track.trackCode} "${title}"`
    if (year) {
      const { rows, groups } = parseTable(table, where)
      sections.push({ kind: "year", studyYear: Number(year[1]), rows, groups })
    } else {
      const groupCode = clean(group?.[1] ?? "")
      const anchor = titleTable.previousElementSibling?.getAttribute("name")?.match(/^idGruppo(\d+)$/)
      const { rows, groups } = parseTable(table, where)
      if (groups.length) throw new Error(`${where} refers to other groups`)
      const groupId = anchor ? Number(anchor[1]) : groupIdOfRows(table)
      if (!groupId) throw new Error(`${where} has no idGruppo`)
      sections.push({ kind: "group", groupCode, groupId, rows: rows.map((row) => ({ ...row, optional: false })) })
    }
  }
  // Every track's page has a year table, even an empty one ("Nessun insegnamento…"): a page without one ended early.
  if (!sections.some((section) => section.kind === "year"))
    throw new Error(`${track.trackCode}: the page has no study year table`)
  // The search form's "Anno Corso" select, above the tables, lists every study year of the track ("Tutti", 1, 2, 3):
  // a page cut after a year table still has it, and would otherwise replace the later years with nothing.
  const declared = (selectElement(html, "ac_ins")?.querySelectorAll("option") ?? [])
    .map((option) => option.getAttribute("value"))
    .filter((value) => value !== "0")
  const listed = sections.flatMap((section) => (section.kind === "year" ? [String(section.studyYear)] : []))
  if (!declared.length || declared.length !== listed.length || declared.some((year, i) => year !== listed[i]))
    throw new Error(`${track.trackCode}: the page lists years ${listed.join(", ")} of ${declared.join(", ") || "none"}`)
  // A page cut inside a table or before its groups: what's left of it parses, so it must end where pages end.
  if (!/<\/html>\s*$/i.test(html)) throw new Error(`${track.trackCode}: the page ends before </html>`)
  const keys = sections.map(sectionKey)
  const repeated = keys.find((key, i) => keys.indexOf(key) !== i)
  if (repeated) throw new Error(`${track.trackCode}: section ${repeated} appears twice`)
  return { academicYear, courseCode, track, lang, sections }
}

/** A group's `idGruppo`, from its rows' links, when the page has no anchor before its title. */
function groupIdOfRows(table: HTMLElement) {
  const ids = new Set(
    table
      .querySelectorAll('a[href*="idGruppo="]')
      .map((a) => new URL(a.getAttribute("href") ?? "", MANIFESTO_URL).searchParams.get("idGruppo"))
  )
  return ids.size === 1 ? Number([...ids][0]) : null
}

type Block = { total: number; explicit: boolean; rows: ManifestoRow[]; refs: number }

function parseTable(table: HTMLElement, where: string) {
  const rows: ManifestoRow[] = []
  const groups: ManifestoGroupRef[] = []
  const blocks: Block[] = []
  let block: (Block & { left: number }) | null = null
  for (const tr of table.querySelectorAll("tr")) {
    const cells = tr.querySelectorAll(":scope > td")
    const first = clean(cells[0]?.text ?? "")
    const isExam = /^\d{6}$/.test(first)
    const refCell = cells.find((cell) => cell.querySelector('a[href^="#idGruppo"]'))
    if (!isExam && !(first === "--" && refCell)) {
      // Separators, "Nessun insegnamento…", the "Offerta non diversificata" link: one cell across the table.
      if (cells.length > 2) throw new Error(`${where}: unreadable row "${clean(tr.text).slice(0, 80)}"`)
      // A separator beside a "CFU Gruppo" cell still takes one of the rows it spans.
      if (block?.left) block.left--
      continue
    }
    const nameCell = isExam
      ? cells.find((cell) => cell.querySelectorAll(DETAIL_LINK).some((a) => clean(a.text) !== ""))
      : refCell
    if (!nameCell) throw new Error(`${where}: row ${first} has no name`)
    const after = cells.slice(cells.indexOf(nameCell) + 1)
    // "Num Sez" is a number; the language cell holds flags or "--".
    const sectionsText = after[0] && !after[0].querySelector("img") && /^\d+$/.test(clean(after[0].text))
    const sections = sectionsText ? Number(clean(after.shift()?.text ?? "")) : null
    if (after.length !== 5 && after.length !== 6)
      throw new Error(`${where}: row ${first} has ${after.length} cells after its name`)
    const [languageCell, campusCell, typeCell, periodCell, cfuCell, groupCfuCell] = after as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
      HTMLElement,
      HTMLElement,
      HTMLElement | undefined,
    ]

    if (groupCfuCell) {
      // A "CFU Gruppo" cell starts a block of rows that share its total, e.g. "12.0 (Grp. Opz.)" over 7 rows.
      if (block?.left) throw new Error(`${where}: row ${first} starts a CFU block inside another`)
      const text = clean(groupCfuCell.text)
      // rowspan is a decimal count, as HTML reads it: 0 spans the rest of the row group (its tbody), and a larger
      // count stops there too.
      const rowspan = groupCfuCell.getAttribute("rowspan")?.trim() ?? "1"
      const rowGroup = tr.parentNode.querySelectorAll(":scope > tr")
      const rest = rowGroup.length - rowGroup.indexOf(tr)
      const count = /^\d+$/.test(rowspan) ? Number(rowspan) : Number.NaN
      const span = count === 0 ? rest : Math.min(count, rest)
      if (!Number.isInteger(span) || span < 1)
        throw new Error(`${where}: row ${first} has an unreadable CFU Gruppo rowspan "${rowspan}"`)
      const match = /^(\d+(?:\.\d+)?)(?:\s*\((Grp\.?\s*Opz\.?)\))?$/i.exec(text)
      const total = Number(match?.[1])
      // Without its total a block of exams can't be told from a choice among them.
      if (!Number.isFinite(total)) throw new Error(`${where}: row ${first} has an unreadable CFU Gruppo "${text}"`)
      block = {
        total,
        explicit: Boolean(match?.[2]),
        rows: [],
        refs: 0,
        left: span,
      }
      blocks.push(block)
    }
    const current = block?.left ? block : null
    if (block?.left) block.left--

    if (!isExam) {
      const link = nameCell.querySelector('a[href^="#idGruppo"]')
      const groupCode = clean(link?.text ?? "").replace(/^(?:Gruppo|Group)\s+/i, "")
      const text = clean(
        nameCell.childNodes
          .filter((node) => !(node as HTMLElement).classList?.contains("cls_note"))
          .map((node) => node.text)
          .join(" ")
      )
      if (!GROUP_REF.test(text)) throw new Error(`${where}: unreadable group row "${text}"`)
      const groupId = Number(link?.getAttribute("href")?.replace("#idGruppo", ""))
      if (!groupCode || !Number.isInteger(groupId) || groupId <= 0)
        throw new Error(`${where}: unreadable group row "${text}"`)
      groups.push({ groupCode, groupId })
      if (current) current.refs++
      continue
    }

    // Rows in a "sequenza" block nest the name link in a second one that also wraps the note
    // (<a><a>NAME</a><div class="cls_note">NOTE</div></a>): read the innermost link only.
    const link = nameCell
      .querySelectorAll(DETAIL_LINK)
      .find((a) => !a.querySelector(DETAIL_LINK) && clean(a.text) !== "") as HTMLElement
    const languages = languageCell
      .querySelectorAll("img")
      .map((img) => img.getAttribute("src")?.match(/flag_collection\/(\w+)\.png$/)?.[1] ?? "")
      .map((flag) => {
        const language = FLAGS[flag]
        if (!language) throw new Error(`${where}: row ${first} has an unknown language flag "${flag}"`)
        return language
      })
    if (!languages.length && clean(languageCell.text) !== "--")
      throw new Error(`${where}: row ${first} has an unreadable language "${clean(languageCell.text)}"`)
    const campus = clean(campusCell.text)
    const type = clean(typeCell.text)
    // The part in brackets, as in "10.0[1.0]", is the number of CFU taught with innovative methods.
    const cfuText = clean(cfuCell.text)
    const cfu = Number(/^(\d+(?:\.\d+)?)(?:\s*\[\s*\d+(?:\.\d+)?\s*\])?$/.exec(cfuText)?.[1])
    if (!Number.isFinite(cfu)) throw new Error(`${where}: row ${first} has unreadable CFU "${cfuText}"`)
    const row: ManifestoRow = {
      examCode: first,
      name: clean(link.text),
      sections,
      languages: [...new Set(languages)],
      campus: campus && campus !== "--" ? campus : null,
      type: type && type !== "--" ? type : null,
      period: periodOf(clean(periodCell.text), `${where}: row ${first}`),
      cfu,
      optional: false,
    }
    rows.push(row)
    current?.rows.push(row)
  }
  for (const b of blocks) {
    // One exam listed once per period or section (1036's PROVA FINALE in both semesters under one 12 CFU total) is
    // one exam to take, not a choice: count each code once. Listed with different CFU it isn't one exam, and which
    // row came last would decide the choice: the page changed.
    const cfuByCode = new Map<string, number>()
    for (const row of b.rows) {
      const cfu = cfuByCode.get(row.examCode)
      if (cfu !== undefined && cfu !== row.cfu)
        throw new Error(`${where}: ${row.examCode} has ${cfu} and ${row.cfu} CFU under one CFU Gruppo total`)
      cfuByCode.set(row.examCode, row.cfu)
    }
    const sum = [...cfuByCode.values()].reduce((total, cfu) => total + cfu, 0)
    const choice = b.explicit || b.refs > 0 || b.total < sum - 1e-9
    if (choice && cfuByCode.size + b.refs > 1) for (const row of b.rows) row.optional = true
  }
  return { rows, groups }
}

/**
 * The "Periodo" cell: "1° sem", "2nd sem", "1° trim" (572 Industrial Engineering's trimesters, from 2026/27),
 * "Annuale".
 */
function periodOf(text: string, where: string): Period | null {
  const match = text.match(/^([1-3])\s*(?:°|st|nd|rd)\s*(sem|trim)/i)
  const period = match && `${match[2]?.toLowerCase() === "sem" ? "S" : "T"}${match[1]}`
  if (period && (PERIODS as readonly string[]).includes(period)) return period as Period
  if (/^annual/i.test(text)) return null
  throw new Error(`${where} has an unknown period "${text}"`)
}

/** A row once both languages are read. */
export type MergedRow = Omit<ManifestoRow, "name"> & { nameIt: string; nameEn: string }
export type MergedSection =
  | { kind: "year"; studyYear: number; rows: MergedRow[]; groups: ManifestoGroupRef[] }
  | { kind: "group"; groupCode: string; groupId: number; rows: MergedRow[] }
export type MergedManifesto = Omit<Manifesto, "lang" | "sections"> & { sections: MergedSection[] }

/**
 * The Italian page with the English page's names. Both list the same sections and rows, with the same codes, periods,
 * CFU and the rest, in the same order; anything else means one of them changed or failed to load, so it throws.
 */
export function mergeLanguages(it: Manifesto, en: Manifesto): MergedManifesto {
  const page = `${it.academicYear} ${it.courseCode} ${it.track.trackCode}`
  if (it.lang !== "IT" || en.lang !== "EN") throw new Error(`${page}: expected an IT and an EN page`)
  if (
    it.academicYear !== en.academicYear ||
    it.courseCode !== en.courseCode ||
    it.track.trackCode !== en.track.trackCode
  )
    throw new Error(`${page}: the EN page is ${en.academicYear} ${en.courseCode} ${en.track.trackCode}`)
  const itKeys = it.sections.map(sectionKey)
  const enKeys = en.sections.map(sectionKey)
  if (itKeys.length !== enKeys.length || itKeys.some((key, i) => key !== enKeys[i]))
    throw new Error(`${page}: the IT page has sections ${itKeys.join(", ")}, the EN page ${enKeys.join(", ")}`)
  const sections = it.sections.map((section, i): MergedSection => {
    const other = en.sections[i] as ManifestoSection
    // Everything but the name, row by row: the same in both languages.
    const placements = (s: ManifestoSection) => s.rows.map(({ name: _, ...row }) => JSON.stringify(row)).join("\n")
    // The groups a year refers to, or the group's own id: the same `idGruppo` in both languages. As JSON, so a code
    // can't read like two once joined.
    const refs = (s: ManifestoSection) =>
      JSON.stringify(s.kind === "year" ? s.groups.map((g) => [g.groupCode, g.groupId]) : s.groupId)
    if (placements(section) !== placements(other) || refs(section) !== refs(other))
      throw new Error(`${page}: ${sectionKey(section)} lists different exams or groups in IT and EN`)
    const rows = section.rows.map(({ name, ...row }, j) => ({
      ...row,
      nameIt: name,
      nameEn: other.rows[j]?.name ?? name,
    }))
    return { ...section, rows }
  })
  return { academicYear: it.academicYear, courseCode: it.courseCode, track: it.track, sections }
}

// The normalised file: one per academic year, reviewed and loaded by a data migration, like the courses' file.

const examCode = z.string().regex(/^\d{6}$/)
// PostgreSQL's integer, smallint and real, so a hand-edited file the data migration can't load fails here.
const int4 = z.number().int().positive().max(2_147_483_647)
const smallint = z.number().int().positive().max(32_767)
// What a real column stores is Math.fround's value: one that rounds to Infinity or, but for 0, to 0 is out of range.
const real = z
  .number()
  .nonnegative()
  .refine((n) => n === 0 || (Number.isFinite(Math.fround(n)) && Math.fround(n) !== 0), "out of range for real")
/** Drizzle splits a migration on this text wherever it appears, even inside a quoted literal. */
const STATEMENT_BREAKPOINT = "--> statement-breakpoint"
const text = z
  .string()
  .refine((value) => !value.includes(STATEMENT_BREAKPOINT), `contains "${STATEMENT_BREAKPOINT}"`)
  .refine((value) => !value.includes("\0"), "contains a NUL character")
  .refine((value) => value.isWellFormed(), "contains an unpaired UTF-16 surrogate")
const nonEmpty = text.min(1)
/** A table's rows are stored by their index, in a smallint column: positions 0 through 32,767. */
const MAX_ROWS = 32_768
export const placementSchema = z.object({
  examCode,
  /** "Num Sez", when the page says. */
  sections: smallint.nullable(),
  languages: z.array(text),
  campus: text.nullable(),
  type: text.nullable(),
  period: z.enum(PERIODS).nullable(),
  cfu: real,
})
export type Placement = z.infer<typeof placementSchema>
export const yearPlacementSchema = placementSchema.extend({ optional: z.boolean() })
export type YearPlacement = z.infer<typeof yearPlacementSchema>

export const examFileSchema = z
  .object({
    /** The first calendar year of the academic year, e.g. 2026 for 2026/2027. */
    academicYear: int4,
    /**
     * Set on a file that holds only some of the year's courses (`exams.ts --school`, `--courses`, `--regulation`): which
     * ones. The data migration replaces every row of the year, so it refuses such a file.
     */
    partial: z.string().min(1).optional(),
    /** Every exam the year's pages list, by code. */
    exams: z.array(z.object({ examCode, nameIt: nonEmpty, nameEn: nonEmpty })),
    tracks: z.array(
      z.object({
        courseCode: int4,
        trackCode: nonEmpty,
        name: nonEmpty,
        /** Another track of the course that lists the same rows (Design's class sections C1, C2…): it stands for both. */
        sameAs: nonEmpty.nullable(),
        years: z.array(
          z.object({
            studyYear: z.number().int().min(1).max(6),
            exams: z.array(yearPlacementSchema).max(MAX_ROWS),
            /** The groups this year's table refers to, by `groupId`. */
            groups: z.array(int4),
          })
        ),
        /** Every group the page lists, whether or not a year table refers to it. */
        groups: z.array(int4),
      })
    ),
    groups: z.array(
      z.object({
        /** Polimi's `idGruppo`. A cross-programme group listed under several ids keeps the lowest. */
        groupId: int4,
        groupCode: nonEmpty,
        /** Listed by many courses (TAB ENHANCE, SOFT SKILLS, DOT, TABELLA SWT - …), stored once. */
        crossProgramme: z.boolean(),
        /** Taught by another university (TAB ENHANCE's alliance). */
        externalProvider: z.boolean(),
        exams: z.array(placementSchema).max(MAX_ROWS),
      })
    ),
  })
  // What the data migration's keys and foreign keys need, so a hand-edited file fails here and not halfway through it.
  .superRefine((file, ctx) => {
    const problem = (message: string) => ctx.addIssue({ code: "custom", message })
    const repeated = (keys: string[]) => {
      const seen = new Set<string>()
      const duplicates: string[] = []
      for (const key of keys) {
        if (seen.has(key)) duplicates.push(key)
        else seen.add(key)
      }
      return duplicates
    }
    const exams = new Set(file.exams.map((exam) => exam.examCode))
    const groups = new Set(file.groups.map((group) => group.groupId))
    const tracks = new Map(file.tracks.map((track) => [`${track.courseCode} ${track.trackCode}`, track]))
    for (const code of repeated(file.exams.map((exam) => exam.examCode))) problem(`Exam ${code} is listed twice`)
    for (const id of repeated(file.groups.map((group) => String(group.groupId)))) problem(`Group ${id} is listed twice`)
    for (const key of repeated(file.tracks.map((track) => `${track.courseCode} ${track.trackCode}`)))
      problem(`Track ${key} is listed twice`)
    const unknownExams = (where: string, placements: Placement[]) => {
      for (const { examCode } of placements)
        if (!exams.has(examCode)) problem(`${where} lists unknown exam ${examCode}`)
    }
    for (const group of file.groups) {
      unknownExams(`Group ${group.groupId}`, group.exams)
      if (group.externalProvider && !group.crossProgramme)
        problem(`Group ${group.groupId} is taught by another university but isn't cross-programme`)
    }
    for (const track of file.tracks) {
      const where = `Track ${track.courseCode} ${track.trackCode}`
      if (track.sameAs !== null) {
        const target = tracks.get(`${track.courseCode} ${track.sameAs}`)
        if (!target || target.sameAs !== null || target === track)
          problem(`${where} is the same as ${track.sameAs}, which isn't a track of its own`)
        if (track.years.length || track.groups.length) problem(`${where} is the same as another and has rows`)
      }
      for (const id of repeated(track.groups.map(String))) problem(`${where} lists group ${id} twice`)
      for (const id of track.groups) if (!groups.has(id)) problem(`${where} lists unknown group ${id}`)
      for (const year of repeated(track.years.map((y) => String(y.studyYear))))
        problem(`${where} has year ${year} twice`)
      for (const year of track.years) {
        unknownExams(`${where} year ${year.studyYear}`, year.exams)
        for (const id of year.groups)
          if (!track.groups.includes(id)) problem(`${where} year ${year.studyYear} refers to group ${id}, not listed`)
      }
    }
  })
export type ExamFile = z.infer<typeof examFileSchema>

/** Groups whose exams many courses offer: stored once, and left out of a course's own electives. */
export const CROSS_PROGRAMME_GROUPS = [/^TAB ENHANCE$/, /^SOFT SKILLS$/, /^DOT$/, /^TABELLA SWT - /]
/** Cross-programme groups taught by other universities, which recommendations leave out. */
export const EXTERNAL_PROVIDER_GROUPS = [/^TAB ENHANCE$/]
const matches = (patterns: RegExp[], code: string) => patterns.some((pattern) => pattern.test(code))

const placementOf = ({ examCode, sections, languages, campus, type, period, cfu }: MergedRow): Placement => ({
  examCode,
  sections,
  languages,
  campus,
  type,
  period,
  cfu,
})

/** Whether two groups list the same exams: pages list a group's ties in any order. */
const sameExams = (a: Placement[], b: Placement[]) => {
  const key = (exams: Placement[]) => JSON.stringify(exams.map((exam) => JSON.stringify(exam)).sort())
  return key(a) === key(b)
}

/**
 * Builds a year's file from its merged track pages:
 * - each exam once, by code, with its names (when pages disagree on a name, the most common wins and a warning says so);
 * - a track that lists the same rows as an earlier track of the same course, in any order within each table, points
 *   to it (`sameAs`) instead;
 * - each group once, by `idGruppo`, and each cross-programme group once by its code when its tables are identical.
 *
 * `warnings` lists what the reviewer should look at: names that differ, a group id listed with different exams,
 * cross-programme tables that differ, other groups listed by more than one course, and references to a group no page
 * lists (left out).
 * A reference whose code disagrees with the group defined at its ID is rejected.
 */
export function buildExamFile(academicYear: number, pages: MergedManifesto[]) {
  const warnings: string[] = []
  const names = new Map<string, Map<string, { nameIt: string; nameEn: string; count: number }>>()
  const groups = new Map<number, { groupCode: string; exams: Placement[]; courses: Set<number> }>()
  const tracks: ExamFile["tracks"] = []
  const contents = new Map<string, string>()

  const sorted = [...pages].sort(
    (a, b) => a.courseCode - b.courseCode || a.track.trackCode.localeCompare(b.track.trackCode)
  )
  for (const page of sorted) {
    if (page.academicYear !== academicYear)
      throw new Error(`${page.courseCode} ${page.track.trackCode} is from ${page.academicYear}, not ${academicYear}`)
    for (const section of page.sections) {
      for (const row of section.rows) {
        const byName = names.get(row.examCode) ?? new Map()
        const key = `${row.nameIt}\n${row.nameEn}`
        const entry = byName.get(key) ?? { nameIt: row.nameIt, nameEn: row.nameEn, count: 0 }
        entry.count++
        byName.set(key, entry)
        names.set(row.examCode, byName)
      }
      if (section.kind !== "group") continue
      const exams = section.rows.map(placementOf)
      const known = groups.get(section.groupId)
      if (!known)
        groups.set(section.groupId, { groupCode: section.groupCode, exams, courses: new Set([page.courseCode]) })
      else {
        known.courses.add(page.courseCode)
        if (known.groupCode !== section.groupCode || !sameExams(known.exams, exams))
          warnings.push(
            `Group ${section.groupId} (${known.groupCode}) differs in ${page.courseCode} ${page.track.trackCode}: kept the first`
          )
      }
    }
  }

  // With every group's definition collected, resolve references to groups listed on other pages too.
  for (const page of sorted) {
    if (tracks.some((t) => t.courseCode === page.courseCode && t.trackCode === page.track.trackCode))
      throw new Error(`${page.courseCode} ${page.track.trackCode} appears twice`)
    const years = page.sections.flatMap((section) => {
      if (section.kind !== "year") return []
      const groupIds = section.groups.map(({ groupCode, groupId }) => {
        const known = groups.get(groupId)
        if (known && known.groupCode !== groupCode)
          throw new Error(
            `${page.courseCode} ${page.track.trackCode} year ${section.studyYear} refers to group ${groupId} as "${groupCode}", but it is listed as "${known.groupCode}"`
          )
        return groupId
      })
      return [
        {
          studyYear: section.studyYear,
          exams: section.rows.map((row) => ({ ...placementOf(row), optional: row.optional })),
          groups: groupIds,
        },
      ]
    })
    const pageGroups = page.sections.flatMap((section) => (section.kind === "group" ? [section.groupId] : []))
    for (const year of years) for (const id of year.groups) if (!pageGroups.includes(id)) pageGroups.push(id)
    // Whether it's the same as another track is settled once cross-programme groups have one id each.
    tracks.push({
      courseCode: page.courseCode,
      trackCode: page.track.trackCode,
      name: page.track.name,
      sameAs: null,
      years,
      groups: pageGroups,
    })
  }

  // Cross-programme groups listed under several ids: one when their tables are identical.
  const canonical = new Map<number, number>()
  const byCode = new Map<string, number[]>()
  for (const [id, group] of [...groups].sort(([a], [b]) => a - b))
    if (matches(CROSS_PROGRAMME_GROUPS, group.groupCode))
      byCode.set(group.groupCode, [...(byCode.get(group.groupCode) ?? []), id])
  for (const [code, ids] of byCode) {
    const kept: number[] = []
    for (const id of ids) {
      const same = kept.find((k) => sameExams(groups.get(k)?.exams ?? [], groups.get(id)?.exams ?? []))
      if (same) {
        canonical.set(id, same)
        for (const course of groups.get(id)?.courses ?? []) groups.get(same)?.courses.add(course)
        groups.delete(id)
      } else kept.push(id)
    }
    if (kept.length > 1) warnings.push(`Cross-programme group ${code} has different tables: ${kept.join(", ")}`)
  }
  const idOf = (id: number) => canonical.get(id) ?? id
  // Design's class sections list the same rows, each in its own order; so can tracks that list a cross-programme
  // group under different ids. Tracks are sorted, so the first of the course's alike tracks is the one kept.
  const canonicalIds = (ids: number[]) => [...new Set(ids.map(idOf))]
  const sortedJson = (values: unknown[]) => values.map((value) => JSON.stringify(value)).sort()
  for (const track of tracks) {
    track.groups = canonicalIds(track.groups)
    for (const year of track.years) year.groups = canonicalIds(year.groups)
    const content = `${track.courseCode}\n${JSON.stringify([
      track.years.map((year) => [year.studyYear, sortedJson(year.exams), sortedJson(year.groups)]),
      sortedJson(track.groups),
    ])}`
    track.sameAs = contents.get(content) ?? null
    if (track.sameAs) {
      track.years = []
      track.groups = []
    } else contents.set(content, track.trackCode)
  }
  for (const track of tracks) {
    // A group no page lists has no exams to point to: dropped, for the reviewer to look at.
    const missing = track.groups.filter((id) => !groups.has(idOf(id)))
    for (const id of missing)
      warnings.push(`${track.courseCode} ${track.trackCode} refers to group ${id}, which no page lists: left out`)
    const known = (ids: number[]) => [...new Set(ids.filter((id) => !missing.includes(id)).map(idOf))]
    track.groups = known(track.groups)
    for (const id of track.groups) groups.get(id)?.courses.add(track.courseCode)
    for (const year of track.years) year.groups = known(year.groups)
  }
  for (const [id, group] of groups)
    if (!matches(CROSS_PROGRAMME_GROUPS, group.groupCode) && group.courses.size > 1)
      warnings.push(
        `Group ${id} (${group.groupCode}) is listed by courses ${[...group.courses].sort((a, b) => a - b).join(", ")}`
      )

  const exams = [...names]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([examCode, byName]) => {
      const options = [...byName.values()].sort((a, b) => b.count - a.count)
      const [best] = options as [(typeof options)[number]]
      if (options.length > 1)
        warnings.push(
          `Exam ${examCode} has several names: ${options.map((o) => `"${o.nameIt}" / "${o.nameEn}" (${o.count})`).join(", ")}`
        )
      return { examCode, nameIt: best.nameIt, nameEn: best.nameEn }
    })
  const file: ExamFile = {
    academicYear,
    exams,
    tracks,
    groups: [...groups]
      .sort(([a], [b]) => a - b)
      .map(([groupId, group]) => ({
        groupId,
        groupCode: group.groupCode,
        crossProgramme: matches(CROSS_PROGRAMME_GROUPS, group.groupCode),
        externalProvider: matches(EXTERNAL_PROVIDER_GROUPS, group.groupCode),
        exams: group.exams,
      })),
  }
  return { file: examFileSchema.parse(file), warnings }
}

const isScalar = (value: unknown) => typeof value !== "object" || value === null
/** Whether a value holds only scalars and lists of scalars (an exam, a row, a list of ids): it goes on one line. */
const isFlat = (value: unknown) =>
  isScalar(value) ||
  Object.values(value as object).every((item) => isScalar(item) || (Array.isArray(item) && item.every(isScalar)))

function layout(value: unknown, indent: string): string {
  if (isFlat(value)) return JSON.stringify(value)
  const inner = `${indent}  `
  const lines = Array.isArray(value)
    ? value.map((item) => inner + layout(item, inner))
    : Object.entries(value as object)
        // As JSON.stringify does: an optional field left undefined (`partial`) isn't written.
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => `${inner}${JSON.stringify(key)}: ${layout(item, inner)}`)
  const [open, close] = Array.isArray(value) ? ["[", "]"] : ["{", "}"]
  return `${open}\n${lines.join(",\n")}\n${indent}${close}`
}

/**
 * A year's file as it's committed: indented down to each exam and each row (placement), which takes one line. A full
 * year is thousands of rows, and ten lines per row would make its `git diff` too long to read; on one line, a changed
 * row is one changed line. Biome doesn't format `data/exams/`: it would split the rows longer than 120 characters.
 */
export const formatExamFile = (file: ExamFile) => `${layout(examFileSchema.parse(file), "")}\n`

/** What changed in the exams from one year's file to the next, for the person reviewing the import. */
export function diffExamFiles(previous: ExamFile | null, next: ExamFile) {
  const before = new Map((previous?.exams ?? []).map((exam) => [exam.examCode, exam]))
  const after = new Map(next.exams.map((exam) => [exam.examCode, exam]))
  return {
    added: next.exams.filter((exam) => !before.has(exam.examCode)),
    removed: [...before.values()].filter((exam) => !after.has(exam.examCode)),
    renamed: next.exams.flatMap((exam) => {
      const old = before.get(exam.examCode)
      return old && (old.nameIt !== exam.nameIt || old.nameEn !== exam.nameEn) ? [{ before: old, after: exam }] : []
    }),
  }
}

const nullable = (value: string | number | null) =>
  value === null ? "NULL" : typeof value === "number" ? String(value) : literal(value)

/** Rows per INSERT, so no statement grows too large to read in a diff. */
const CHUNK = 500

function inserts(table: string, columns: string[], rows: string[][]) {
  const statements: string[] = []
  for (let i = 0; i < rows.length; i += CHUNK)
    statements.push(
      [
        `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES`,
        `${rows
          .slice(i, i + CHUNK)
          .map((row) => `(${row.join(", ")})`)
          .join(",\n")};`,
      ].join("\n")
    )
  return statements
}

/**
 * The data migration for one year's file: replaces every row of that academic year, leaving other years alone, so
 * running it again changes nothing.
 */
export function examsMigrationSql(input: ExamFile) {
  // An unchecked file isn't turned into SQL: it would fail halfway through the migration.
  const file = examFileSchema.parse(input)
  const year = file.academicYear
  if (file.partial)
    throw new Error(
      `The ${year}/${year + 1} file holds only part of the year (${file.partial}): its migration would delete the ` +
        "rest of the year's rows"
    )
  const placement = (p: Placement) => [
    literal(p.examCode),
    nullable(p.sections),
    textArray(p.languages),
    nullable(p.campus),
    nullable(p.type),
    nullable(p.period),
    String(p.cfu),
  ]
  const placementColumns = ["exam_code", "sections", "languages", "campus", "type", "period", "cfu"]
  const statements = [
    // Children first: the foreign keys would cascade, but this says what goes.
    ...["track_groups", "track_exams", "group_exams", "tracks", "exam_groups", "exams"].map(
      (table) => `DELETE FROM "polimi_${table}" WHERE "academic_year" = ${year};`
    ),
    ...inserts(
      "polimi_exams",
      ["academic_year", "exam_code", "name_it", "name_en"],
      file.exams.map((e) => [String(year), literal(e.examCode), literal(e.nameIt), literal(e.nameEn)])
    ),
    ...inserts(
      "polimi_tracks",
      ["academic_year", "course_code", "track_code", "name", "same_as"],
      // A track that points to another comes after it.
      [...file.tracks]
        .sort((a, b) => Number(a.sameAs !== null) - Number(b.sameAs !== null))
        .map((t) => [String(year), String(t.courseCode), literal(t.trackCode), literal(t.name), nullable(t.sameAs)])
    ),
    ...inserts(
      "polimi_exam_groups",
      ["academic_year", "group_id", "group_code", "cross_programme", "external_provider"],
      file.groups.map((g) => [
        String(year),
        String(g.groupId),
        literal(g.groupCode),
        String(g.crossProgramme),
        String(g.externalProvider),
      ])
    ),
    ...inserts(
      "polimi_track_exams",
      ["academic_year", "course_code", "track_code", "study_year", "position", ...placementColumns, "optional"],
      file.tracks.flatMap((t) =>
        t.years.flatMap((y) =>
          y.exams.map((p, position) => [
            String(year),
            String(t.courseCode),
            literal(t.trackCode),
            String(y.studyYear),
            String(position),
            ...placement(p),
            String(p.optional),
          ])
        )
      )
    ),
    ...inserts(
      "polimi_group_exams",
      ["academic_year", "group_id", "position", ...placementColumns],
      file.groups.flatMap((g) =>
        g.exams.map((p, position) => [String(year), String(g.groupId), String(position), ...placement(p)])
      )
    ),
    ...inserts(
      "polimi_track_groups",
      ["academic_year", "course_code", "track_code", "group_id", "study_years"],
      file.tracks.flatMap((t) =>
        t.groups.map((groupId) => [
          String(year),
          String(t.courseCode),
          literal(t.trackCode),
          String(groupId),
          intArray(t.years.filter((y) => y.groups.includes(groupId)).map((y) => y.studyYear)),
        ])
      )
    ),
  ]
  return [
    `-- Politecnico's exam catalogue for ${year}/${year + 1}, from scripts/polimi-courses/data/exams.`,
    statements.join(`\n${STATEMENT_BREAKPOINT}\n`),
    "",
  ].join("\n")
}
