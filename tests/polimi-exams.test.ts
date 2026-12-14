import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import {
  buildExamFile,
  diffExamFiles,
  type ExamFile,
  examFileSchema,
  examsMigrationSql,
  formatExamFile,
  type Manifesto,
  type ManifestoGroupRef,
  type MergedManifesto,
  manifestoUrl,
  mergeLanguages,
  offersUndiversifiedTrack,
  parseManifesto,
  parseTrackList,
  parseTrackOptions,
  sectionKey,
} from "@/polimi/exams"

const page = (name: string) => readFileSync(new URL(`./fixtures/polimi/${name}`, import.meta.url), "utf8")
const manifesto = (name: string) => parseManifesto(page(`manifesto-${name}.html`))
const keys = (m: Manifesto | MergedManifesto) => m.sections.map(sectionKey)
const codes = (m: Manifesto | MergedManifesto, key: string) =>
  m.sections.find((s) => sectionKey(s) === key)?.rows.map((row) => row.examCode)
/** A page read only in Italian, for the builder: its names stand for the English ones. */
const italianOnly = (m: Manifesto) => mergeLanguages(m, { ...m, lang: "EN" })
/** The page as another course's or track's, with some of its groups under other ids. */
const withIds = (m: MergedManifesto, course: number, track: string, ids: Record<string, number>) => ({
  ...m,
  courseCode: course,
  track: { trackCode: track, name: track },
  sections: m.sections.map((s) =>
    s.kind === "group"
      ? { ...s, groupId: ids[s.groupCode] ?? s.groupId }
      : { ...s, groups: s.groups.map((g) => ({ ...g, groupId: ids[g.groupCode] ?? g.groupId })) }
  ),
})

describe("Politecnico manifesto exams", () => {
  it("reads a 3I bachelor track: year tables, a group and the rows' fields", () => {
    const m = manifesto("2026-531-IT1-IT")
    expect(m).toMatchObject({
      academicYear: 2026,
      courseCode: 531,
      track: { trackCode: "IT1", name: "Ingegneria Informatica e Comunicazioni" },
      lang: "IT",
    })
    expect(keys(m)).toEqual(["year:1", "year:2", "year:3", "group:TABA"])
    expect(m.sections[0]?.rows[0]).toEqual({
      examCode: "082740",
      name: "ANALISI MATEMATICA 1",
      sections: null,
      languages: ["it"],
      campus: "MI",
      type: "M",
      period: "S1",
      cfu: 10,
      optional: false,
    })
    const year2 = m.sections[1]
    expect(year2?.kind === "year" && year2.groups).toEqual([{ groupCode: "TABA", groupId: 5653 }])
    // "10.0[1.0]": the innovative-teaching CFU in brackets aren't extra CFU.
    expect(year2?.rows.find((row) => row.examCode === "052425")?.cfu).toBe(10)
    // A block of 10 CFU over LOGICA E ALGEBRA, the TABA group and ELETTROMAGNETISMO: a choice. So is a pair of
    // sequences (course + its final project) under one 11-CFU total; a lone row isn't.
    const optional = Object.fromEntries(year2?.rows.map((row) => [row.examCode, row.optional]) ?? [])
    expect(optional).toMatchObject({ "052425": false, "085903": true, "093506": true, "099322": true, "054440": true })
    expect(optional["085905"]).toBe(false)
    // "Offerta definita sul Piano di Studio…": no rows of its own.
    expect(codes(m, "year:3")).toEqual([])
    expect(codes(m, "group:TABA")).toEqual(["085900", "058081", "058083"])
    expect(m.sections[3]?.rows.every((row) => !row.optional)).toBe(true)
  })

  it("reads a 3I master track with cross-programme groups, notes kept out of the names", () => {
    const m = manifesto("2026-542-T2A-IT")
    // The interdisciplinary programmes' card isn't a section.
    expect(keys(m)).toEqual([
      "year:1",
      "year:2",
      "group:AUT",
      "group:DOT",
      "group:SOFT SKILLS",
      "group:TAB ENHANCE",
      "group:TABELLA SWT - INF",
      "group:TABELLA SWT - INTER",
    ])
    const year1 = m.sections[0]
    expect(year1?.kind === "year" && year1.groups.map((g) => `${g.groupCode}#${g.groupId}`)).toEqual([
      "AUT#5596",
      "DOT#5604",
      "TAB ENHANCE#5683",
      "SOFT SKILLS#5605",
      "TABELLA SWT - INF#5758",
    ])
    // Group references alone in their block don't make the year's own exams optional.
    expect(year1?.rows.every((row) => !row.optional)).toBe(true)
    const enhance = m.sections.find((s) => s.kind === "group" && s.groupCode === "TAB ENHANCE")
    expect(enhance).toMatchObject({ kind: "group", groupId: 5683 })
    expect(enhance?.rows[0]).toEqual({
      examCode: "059911",
      // The page adds "Insegnamento offerto da un Ateneo dell'alleanza Enhance" in the same cell.
      name: "ADVANCED ALGORITHMICS",
      sections: null,
      languages: ["en"],
      campus: null,
      type: "M",
      period: "S1",
      cfu: 9,
      optional: false,
    })
    // "Insegnamento a numero chiuso" too.
    expect(m.sections.find((s) => sectionKey(s) === "group:SOFT SKILLS")?.rows[2]?.name).toBe(
      "CREATIVITY, SCIENCE AND INNOVATION"
    )
    // No language flag, no campus.
    expect(m.sections[1]?.rows[0]).toMatchObject({ examCode: "089254", languages: [], campus: null, type: "V" })
  })

  it("reads AUIC's lab sections, their Num Sez and the optional blocks", () => {
    const m = manifesto("2026-1031-MIA-IT")
    expect(keys(m)).toEqual(["year:1", "year:2", "year:3"])
    const rows = m.sections.flatMap((s) => s.rows)
    expect(rows.find((row) => row.examCode === "055540")).toMatchObject({
      name: "LABORATORIO DI PROGETTAZIONE ARCHITETTONICA 2",
      sections: 15,
      // "Annuale"
      period: null,
      type: "L",
      optional: false,
    })
    expect(rows.find((row) => row.examCode === "099386")?.sections).toBe(14)
    // "12.0 (Grp. Opz.)" over three sections of one lab, each with its own code.
    const labs = rows.filter((row) => row.name === "LABORATORIO DI CONSERVAZIONE DELL'EDILIZIA STORICA")
    expect(labs.map((row) => [row.examCode, row.optional, row.sections])).toEqual([
      ["052928", true, null],
      ["052931", true, null],
      ["052934", true, null],
    ])
    expect(codes(m, "year:2")).toEqual(["055540", "063394", "063395", "063396"])
    expect(offersUndiversifiedTrack(page("manifesto-2026-1031-MIA-IT.html"))).toBe(true)
  })

  it("reads Design's class sections and its undiversified track", () => {
    const c1 = manifesto("2026-1021-C1-IT")
    const c2 = manifesto("2026-1021-C2-IT")
    expect(c1.track).toEqual({ trackCode: "C1", name: "Design della comunicazione 1" })
    expect(c2.track.trackCode).toBe("C2")
    expect(c2.sections).toEqual(c1.sections)
    expect(codes(c1, "year:1")).toEqual(["062177", "062183"])

    const star = manifesto("2026-1021-star-IT")
    expect(star.track).toEqual({ trackCode: "***", name: "Non diversificato" })
    expect(codes(star, "year:1")).toEqual([])
    expect(star.sections[1]?.rows.map((row) => [row.examCode, row.optional])).toEqual([
      ["064439", true],
      ["064438", true],
      ["064437", true],
    ])
    expect(star.sections[2]?.rows.at(-1)).toMatchObject({ examCode: "052821", optional: false, campus: "BV" })
  })

  it("reads the track of a course with only one, which has no track select", () => {
    // As the site serves 517 N1L, 556 MOE and the other single-track courses: the code and name, then a hidden field.
    const dc = page("manifesto-2026-1036-DC-IT.html")
    const single = dc.replace(
      /<select name="k_indir"[\s\S]*?<\/select>/i,
      'DC - Digital Construction<br/><input type="hidden" name="k_indir" value="DC">Sede: Milano Leonardo<br>'
    )
    expect(single).not.toContain('name="k_indir" style')
    expect(parseTrackOptions(single)).toEqual([{ trackCode: "DC", name: "Digital Construction" }])
    expect(offersUndiversifiedTrack(single)).toBe(false)
    const parsed = parseManifesto(single)
    expect(parsed.track).toEqual({ trackCode: "DC", name: "Digital Construction" })
    expect(parsed.sections).toEqual(parseManifesto(dc).sections)
    // Neither a select nor the hidden field: not a track's page.
    const neither = single.replace(/<input type="hidden" name="k_indir" value="DC">/, "")
    expect(() => parseManifesto(neither)).toThrow(/no academic year, course or track selected/)
  })

  it("finds the undiversified track a course page leaves out", () => {
    const tracks = parseTrackList(page("tracks-1036-2026.html"))
    expect(tracks.map((t) => t.trackCode)).toEqual(["DC", "ICD", "IEF", "PMD", "STM"])
    expect(tracks[0]).toEqual({ trackCode: "DC", name: "Digital Construction" })

    const dc = page("manifesto-2026-1036-DC-IT.html")
    expect(parseTrackOptions(dc)[0]).toEqual({ trackCode: "***", name: "Non diversificato" })
    expect(offersUndiversifiedTrack(dc)).toBe(true)
    // "Nessun insegnamento … per il contesto selezionato", with a link to the undiversified offer.
    expect(codes(parseManifesto(dc), "year:2")).toEqual([])
    expect(offersUndiversifiedTrack(page("manifesto-2026-531-IT1-IT.html"))).toBe(false)

    // The same code twice in a year table, once per semester, under one "CFU Gruppo" total each (12.0 over the two
    // PROVA FINALE rows, 6.0 over the two TIROCINIO rows): every student takes both exams, in either semester, so
    // neither is a choice.
    const star = manifesto("2026-1036-star-IT")
    expect(star.sections[1]?.rows.map((row) => [row.examCode, row.period, row.cfu, row.optional])).toEqual([
      ["063764", "S1", 12, false],
      ["063764", "S2", 12, false],
      ["063765", "S1", 6, false],
      ["063765", "S2", 6, false],
    ])
    // Listed with different CFU under one total it isn't one exam: which row came last would decide the choice.
    const starPage = page("manifesto-2026-1036-star-IT.html")
    for (const semester of ["1", "2"]) {
      const cfu = new RegExp(`(${semester}° sem</TD><TD[^>]*>)12\\.0<`)
      expect(starPage).toMatch(cfu)
      expect(() => parseManifesto(starPage.replace(cfu, "$16.0<"))).toThrow(
        /063764 has (6 and 12|12 and 6) CFU under one CFU Gruppo total/
      )
    }
    expect(manifestoUrl({ academicYear: 2026, school: "222", courseCode: 1036, trackCode: "***", lang: "EN" })).toBe(
      "https://onlineservices.polimi.it/manifesti/manifesti/controller/ManifestoPublic.do?aa=2026&k_cf=222&k_corso_la=1036&k_indir=***&ac_ins=0&lang=EN"
    )
  })

  it("reads when an exam is taught: a semester, a trimester or the whole year", () => {
    const starPage = page("manifesto-2026-1036-star-IT.html")
    const first = (period: string) =>
      parseManifesto(starPage.replace(/>1° sem</, `>${period}<`)).sections[1]?.rows[0]?.period
    expect(first("1° sem")).toBe("S1")
    expect(first("2nd sem")).toBe("S2")
    // 572 Industrial Engineering's trimesters, from 2026/27.
    expect(first("1° trim")).toBe("T1")
    expect(first("3rd trim")).toBe("T3")
    expect(first("Annuale")).toBeNull()
    expect(() => first("3° sem")).toThrow(/063764 has an unknown period "3° sem"/)
    expect(() => first("4° trim")).toThrow(/unknown period/)
  })

  it("reads an ICAT track", () => {
    const m = manifesto("2026-507-OAI-IT")
    expect(m).toMatchObject({ courseCode: 507, track: { trackCode: "OAI", name: "Percorso in italiano" } })
    expect(keys(m)).toEqual(["year:1", "year:2", "year:3"])
    expect(m.sections.map((s) => s.rows.length)).toEqual([2, 2, 7])
    expect(m.sections[2]?.rows.find((row) => row.examCode === "064241")).toMatchObject({
      name: "PROVA FINALE (CIV-ICAR/09)",
      type: "V",
      cfu: 2,
      period: "S2",
    })
  })

  it("keeps the note out of a name whose link is nested in a sequence", () => {
    // <a ...><a ...>NAME</a><div class="cls_note">NOTE</div></a>: the outer link's text carries the note.
    const rows = manifesto("2026-507-OAI-IT").sections[2]?.rows ?? []
    expect(rows.find((row) => row.examCode === "054258")).toMatchObject({ name: "PROVA FINALE (CIV-ICAR/02)", cfu: 1 })
    expect(rows.find((row) => row.examCode === "052336")).toMatchObject({ name: "COSTRUZIONI IDRAULICHE" })
  })

  it("reads a 270 course's page, without the SSD SM 639/24 column", () => {
    const m = manifesto("2024-358-I3I-IT")
    expect(m).toMatchObject({ academicYear: 2024, courseCode: 358, track: { trackCode: "I3I", name: "Informatica" } })
    expect(keys(m)).toEqual([
      "year:1",
      "year:2",
      "year:3",
      "group:TABAUT",
      "group:TABINF",
      "group:TABING",
      "group:TABREC",
      "group:TABTLC",
    ])
    const year3 = m.sections[2]
    // A course and its final project in sequence, under one total of their CFU: not a choice.
    expect(year3?.rows.map((row) => [row.examCode, row.cfu, row.optional])).toEqual([
      ["085746", 10, false],
      ["085877", 5, false],
      ["054441", 1, false],
    ])
    expect(year3?.kind === "year" && year3.groups.map((g) => g.groupCode)).toEqual([
      "TABREC",
      "TABAUT",
      "TABINF",
      "TABING",
      "TABTLC",
    ])
    // Two internships with the same name and their own codes.
    expect(m.sections[4]?.rows.map((row) => [row.examCode, row.name, row.cfu])).toEqual([
      ["086369", "TIROCINIO (ING. INFORMATICA)", 10],
      ["097654", "TIROCINIO (ING. INFORMATICA)", 5],
    ])
  })

  it("refuses a page that isn't a track's manifesto", () => {
    expect(() => parseManifesto("<html><body>Nothing here</body></html>")).toThrow(/isn't a track's manifesto/)
    expect(() => parseTrackOptions("<html></html>")).toThrow(/no track select/)
  })

  it("refuses a page that ends before its tables, and keeps an empty year table", () => {
    const dc = page("manifesto-2026-1036-DC-IT.html")
    // Cut right after the search form: the course, the track and the language are there, the tables aren't.
    expect(() => parseManifesto(dc.slice(0, dc.indexOf("TitleInfoCard")))).toThrow(/no study year table/)
    expect(codes(parseManifesto(dc), "year:2")).toEqual([])
  })

  it("refuses a page cut short after a year table or inside one, by the study years its search form offers", () => {
    const it1 = page("manifesto-2026-531-IT1-IT.html")
    const en = page("manifesto-2026-531-IT1-EN.html")
    const dc = page("manifesto-2026-1036-DC-IT.html")
    // Cut right before the title of the nth table, then closed as a whole page would be.
    const cutBefore = (html: string, n: number) => {
      let title = -1
      for (let i = 0; i < n; i++) title = html.indexOf("TitleInfoCard", title + 1)
      return `${html.slice(0, html.lastIndexOf("<TABLE", title))}</body></html>`
    }
    expect(() => parseManifesto(cutBefore(it1, 2))).toThrow(/IT1: the page lists years 1 of 1, 2, 3/)
    expect(() => parseManifesto(cutBefore(en, 3))).toThrow(/IT1: the page lists years 1, 2 of 1, 2, 3/)
    expect(() => parseManifesto(cutBefore(dc, 2))).toThrow(/DC: the page lists years 1 of 1, 2/)
    // A year the select doesn't offer is a mismatch too.
    expect(() => parseManifesto(it1.replace('<option value="3" >3</option>', ""))).toThrow(
      /the page lists years 1, 2, 3 of 1, 2/
    )
    // Cut before the groups, or inside the last one after a whole row: every year is there, but the page doesn't end.
    expect(() => parseManifesto(cutBefore(it1, 4).replace("</body></html>", ""))).toThrow(
      /IT1: the page ends before <\/html>/
    )
    const lastRow = it1.lastIndexOf("<tr>")
    expect(() => parseManifesto(`${it1.slice(0, lastRow)}</TBODY></TABLE>`)).toThrow(/ends before <\/html>/)
    expect(codes(parseManifesto(`${it1.slice(0, lastRow)}</TBODY></TABLE></body></html>`), "group:TABA")).toEqual([
      "085900",
      "058081",
    ])
  })

  it("counts a separator beside a CFU Gruppo cell as one of the rows it spans", () => {
    const dc = page("manifesto-2026-1036-DC-IT.html")
    // Year 1 ends with 062369 and 064538 under one "9.0" total (rowspan 2): put a separator between them, so the total
    // spans three rows, and an exam with its own total after them.
    const start = dc.indexOf('<tr><TD width="5%" class="ElementInfoCard1" style="text-align:center">064538')
    const second = dc.slice(start, dc.indexOf("</tr>", start) + "</tr>".length)
    const next = second.replaceAll("064538", "099999").replace(/<\/tr>$/, "<TD>9.0</TD></tr>")
    const html = dc
      .replace('rowspan="2"', 'rowspan="3"')
      .replace(second, `<TR><TD colspan=12></TD></TR>${second}${next}`)
    expect(parseManifesto(html).sections[0]?.rows.map((row) => [row.examCode, row.optional])).toEqual([
      ["064539", false],
      ["062365", false],
      ["062369", true],
      ["064538", true],
      ["099999", false],
    ])
  })

  it('reads a CFU Gruppo rowspan="0" to the end of its row group, and refuses one it can\'t read', () => {
    const star = page("manifesto-2026-1021-star-IT.html")
    const year2 = (html: string) => parseManifesto(html).sections[1]?.rows.map((row) => [row.examCode, row.optional])
    // Year 2's "12.0 (Grp. Opz.)" over its three rows.
    const spanned = (rowspan: string) => star.replace('rowspan="3"', `rowspan="${rowspan}"`)
    expect(year2(spanned("0"))).toEqual([
      ["064439", true],
      ["064438", true],
      ["064437", true],
    ])
    expect(parseManifesto(spanned("0")).sections[2]).toEqual(manifesto("2026-1021-star-IT").sections[2])
    // Not past its tbody: a block of one exam isn't a choice.
    const third = spanned("0").indexOf('<tr><TD width="5%" class="ElementInfoCard2" style="text-align:center">064437')
    const split = `${spanned("0").slice(0, third)}</TBODY><TBODY>${spanned("0").slice(third)}`
    expect(year2(split)).toEqual([
      ["064439", true],
      ["064438", true],
      ["064437", false],
    ])
    // A leading zero is still zero; anything but decimal digits isn't a count.
    expect(year2(spanned("00"))).toEqual(year2(spanned("0")))
    expect(year2(spanned(" 3 "))).toEqual(year2(star))
    for (const rowspan of ["abc", "-1", "0x2", "+2", "2.0", "1e1", "0b11", "2abc"])
      expect(() => parseManifesto(spanned(rowspan))).toThrow(/unreadable CFU Gruppo rowspan/)
  })

  it("refuses a CFU Gruppo total it can't read", () => {
    const dc = page("manifesto-2026-1036-DC-IT.html")
    // Year 1 ends with 062369 and 064538 under one "9.0" total (rowspan 2): a choice only because 9 < 9 + 9.
    const cell = 'rowspan="2" class="ElementInfoCard2" style="text-align:center">'
    expect(dc.split(`${cell}9.0<`)).toHaveLength(2)
    const withTotal = (total: string) => dc.replace(`${cell}9.0<`, `${cell}${total}<`)
    for (const total of ["unknown", "", "n.d. (Grp. Opz.)", "18.0oops", "18.0.5", "18.0 (unknown)"])
      expect(() => parseManifesto(withTotal(total))).toThrow(/row 062369 has an unreadable CFU Gruppo "/)
    // The annotation marks a choice even when the total equals the sum of the exams' CFU.
    const annotated = parseManifesto(withTotal("18.0 (Grp. Opz.)"))
    expect(annotated.sections[0]?.rows.filter((row) => row.optional).map((row) => row.examCode)).toEqual([
      "062369",
      "064538",
    ])
  })

  it("validates the full exam CFU cell before classifying electives", () => {
    const dc = page("manifesto-2026-1036-DC-IT.html")
    const start = dc.indexOf(">062369</TD>")
    const end = dc.indexOf("</tr>", start)
    const row = dc.slice(start, end)
    const withCfu = (cfu: string) => dc.replace(row, row.replace(">9.0</TD>", `>${cfu}</TD>`))
    for (const cfu of ["0oops", "9.0[1.0]oops", "9.0[unknown]", "9.0[1.0"])
      expect(() => parseManifesto(withCfu(cfu))).toThrow(/row 062369 has unreadable CFU "/)
    const annotated = parseManifesto(withCfu("9.5[1.0]"))
    expect(annotated.sections[0]?.rows.find((exam) => exam.examCode === "062369")).toMatchObject({
      cfu: 9.5,
      optional: true,
    })
  })

  it("stops a positive CFU Gruppo rowspan at the end of its row group", () => {
    const star = page("manifesto-2026-1021-star-IT.html")
    const year2 = (html: string) => parseManifesto(html).sections[1]?.rows.map((row) => [row.examCode, row.optional])
    // Year 2's "12.0 (Grp. Opz.)" spans its three rows: put the third in a tbody of its own.
    const third = star.indexOf('<tr><TD width="5%" class="ElementInfoCard2" style="text-align:center">064437')
    const end = star.indexOf("</tr>", third)
    const split = `${star.slice(0, third)}</TBODY><TBODY>${star.slice(third)}`
    const expected = [
      ["064439", true],
      ["064438", true],
      ["064437", false],
    ]
    expect(year2(split)).toEqual(expected)
    // The third row can then start a block of its own.
    const ownTotal = `${star.slice(0, third)}</TBODY><TBODY>${star.slice(third, end)}<TD>12.0</TD>${star.slice(end)}`
    expect(year2(ownTotal)).toEqual(expected)
  })

  it("merges the Italian and English pages by section and code", () => {
    const merged = mergeLanguages(manifesto("2026-531-IT1-IT"), manifesto("2026-531-IT1-EN"))
    expect(merged.sections[0]?.rows[0]).toMatchObject({
      examCode: "082740",
      nameIt: "ANALISI MATEMATICA 1",
      nameEn: "MATHEMATICAL ANALYSIS 1",
    })
    expect(merged.sections[1]?.rows.find((row) => row.examCode === "054440")).toMatchObject({
      nameIt: "PROVA FINALE (PROGETTO DI SEGNALI PER LE COMUNICAZIONI)",
      nameEn: "FINAL EXAMINATION",
    })
    expect(keys(merged)).toEqual(["year:1", "year:2", "year:3", "group:TABA"])
    const master = mergeLanguages(manifesto("2026-542-T2A-IT"), manifesto("2026-542-T2A-EN"))
    expect(master.sections[1]?.rows[0]).toMatchObject({ nameIt: "PROVA FINALE (INF)", nameEn: "FINAL EXAMINATION" })
  })

  it("refuses to merge pages that list different things", () => {
    const it = manifesto("2026-531-IT1-IT")
    const en = manifesto("2026-531-IT1-EN")
    expect(() => mergeLanguages(en, it)).toThrow(/expected an IT and an EN page/)
    expect(() => mergeLanguages(it, { ...en, track: { trackCode: "I3I", name: "Informatica" } })).toThrow(
      /the EN page is 2026 531 I3I/
    )
    const fewer = { ...en, sections: en.sections.slice(0, 3) }
    expect(() => mergeLanguages(it, fewer)).toThrow(/sections year:1, year:2, year:3, group:TABA/)
    const reordered = {
      ...en,
      sections: en.sections.map((s, i) => (i === 0 ? { ...s, rows: [...s.rows].reverse() } : s)),
    }
    expect(() => mergeLanguages(it, reordered)).toThrow(/year:1 lists different exams or groups/)
    const otherGroupId = {
      ...en,
      sections: en.sections.map((s) => (s.kind === "group" ? { ...s, groupId: s.groupId + 1 } : s)),
    }
    expect(() => mergeLanguages(it, otherGroupId)).toThrow(/group:TABA lists different exams or groups/)
  })

  it("compares the two pages' sections and group references entry by entry, not as joined text", () => {
    const it = manifesto("2026-531-IT1-IT")
    const en = manifesto("2026-531-IT1-EN")
    // Two groups whose codes, joined with "|", read the same in IT and EN.
    const regroup = (m: Manifesto, a: string, b: string): Manifesto => {
      const group = m.sections.find((s) => s.kind === "group")
      if (group?.kind !== "group") throw new Error("no group")
      const others = m.sections.filter((s) => s !== group)
      return {
        ...m,
        sections: [...others, { ...group, groupCode: a }, { ...group, groupCode: b, groupId: group.groupId + 1 }],
      }
    }
    expect(() => mergeLanguages(regroup(it, "TABA|group:X", "Y"), regroup(en, "TABA", "X|group:Y"))).toThrow(
      /the IT page has sections/
    )
    expect(keys(mergeLanguages(regroup(it, "TABA", "Y"), regroup(en, "TABA", "Y")))).toHaveLength(5)
    // Year 2 refers to two groups in IT, and in EN to one whose code reads like both once joined with "," and "#".
    const refersTo = (m: Manifesto, groups: ManifestoGroupRef[]): Manifesto => ({
      ...m,
      sections: m.sections.map((s) => (s.kind === "year" && s.studyYear === 2 ? { ...s, groups } : s)),
    })
    const both = [
      { groupCode: "TABA", groupId: 1 },
      { groupCode: "TABB", groupId: 2 },
    ]
    expect(() => mergeLanguages(refersTo(it, both), refersTo(en, [{ groupCode: "TABA#1,TABB", groupId: 2 }]))).toThrow(
      /year:2 lists different exams or groups/
    )
  })

  it("refuses to merge an exam's rows listed in another order, and names them by row when they match", () => {
    // Year 2 lists PROVA FINALE 063764 once per semester: an EN page with the two rows swapped has the same codes.
    const star = manifesto("2026-1036-star-IT")
    const en = (swap: boolean): Manifesto => ({
      ...star,
      lang: "EN",
      sections: star.sections.map((s, i) => {
        if (i !== 1) return s
        const rows = s.rows.map((row) => ({ ...row, name: `FINAL EXAM (${row.period})` }))
        return { ...s, rows: swap ? [...rows.slice(1, 2), ...rows.slice(0, 1), ...rows.slice(2)] : rows }
      }),
    })
    expect(() => mergeLanguages(star, en(true))).toThrow(/year:2 lists different exams or groups/)
    const merged = mergeLanguages(star, en(false))
    expect(merged.sections[1]?.rows.slice(0, 2).map((row) => [row.period, row.nameEn])).toEqual([
      ["S1", "FINAL EXAM (S1)"],
      ["S2", "FINAL EXAM (S2)"],
    ])
  })
})

describe("Politecnico exam catalogue file", () => {
  const year2026 = () =>
    buildExamFile(2026, [
      mergeLanguages(manifesto("2026-531-IT1-IT"), manifesto("2026-531-IT1-EN")),
      mergeLanguages(manifesto("2026-542-T2A-IT"), manifesto("2026-542-T2A-EN")),
      italianOnly(manifesto("2026-542-T2I-IT")),
      italianOnly(manifesto("2026-1031-MIA-IT")),
      italianOnly(manifesto("2026-1021-C2-IT")),
      italianOnly(manifesto("2026-1021-C1-IT")),
      italianOnly(manifesto("2026-1021-star-IT")),
      italianOnly(manifesto("2026-1036-DC-IT")),
      italianOnly(manifesto("2026-1036-star-IT")),
      italianOnly(manifesto("2026-507-OAI-IT")),
    ])

  it("builds a year's file: exams once, identical tracks pointing to the first, groups once", () => {
    const { file, warnings } = year2026()
    expect(warnings.filter((w) => w.startsWith("Group") || w.startsWith("Cross"))).toEqual([])
    expect(file.tracks.map((t) => `${t.courseCode} ${t.trackCode}`)).toEqual([
      "507 OAI",
      "531 IT1",
      "542 T2A",
      "542 T2I",
      "1021 ***",
      "1021 C1",
      "1021 C2",
      "1031 MIA",
      "1036 ***",
      "1036 DC",
    ])
    const track = (course: number, code: string) =>
      file.tracks.find((t) => t.courseCode === course && t.trackCode === code)
    expect(track(1021, "C2")).toMatchObject({ sameAs: "C1", years: [], groups: [] })
    expect(track(1021, "C1")?.sameAs).toBeNull()
    expect(track(1021, "C1")?.years.map((y) => y.exams.length)).toEqual([2, 2, 2])

    // Each exam once, in code order, even when listed twice in a table or in several tracks.
    const examCodes = file.exams.map((e) => e.examCode)
    expect(examCodes).toEqual([...new Set(examCodes)].sort())
    expect(file.exams.find((e) => e.examCode === "082740")).toEqual({
      examCode: "082740",
      nameIt: "ANALISI MATEMATICA 1",
      nameEn: "MATHEMATICAL ANALYSIS 1",
    })
    expect(track(1036, "***")?.years[1]?.exams.map((e) => e.examCode)).toEqual(["063764", "063764", "063765", "063765"])

    // TAB ENHANCE, SOFT SKILLS and DOT are listed by two tracks and stored once, flagged.
    const groups = Object.fromEntries(file.groups.map((g) => [g.groupCode, g]))
    expect(file.groups.filter((g) => g.groupCode === "TAB ENHANCE")).toHaveLength(1)
    expect(groups["TAB ENHANCE"]).toMatchObject({ groupId: 5683, crossProgramme: true, externalProvider: true })
    expect(groups["SOFT SKILLS"]).toMatchObject({ crossProgramme: true, externalProvider: false })
    expect(groups.DOT?.crossProgramme).toBe(true)
    expect(groups["TABELLA SWT - INTER"]?.crossProgramme).toBe(true)
    expect(groups.TABA).toMatchObject({ groupId: 5653, crossProgramme: false, externalProvider: false })
    expect(groups.TABA?.exams.map((e) => e.examCode)).toEqual(["085900", "058081", "058083"])
    expect(track(542, "T2A")?.groups).toContain(5683)
    expect(track(542, "T2I")?.groups).toEqual([5604, 5605, 5683])
    expect(track(542, "T2I")?.years[1]?.groups).toEqual([5604, 5605, 5683])
    // Listed by the page, referred to by no year table.
    expect(track(542, "T2A")?.groups).toContain(5759)
    expect(track(542, "T2A")?.years.some((y) => y.groups.includes(5759))).toBe(false)
  })

  it("round-trips its schema", () => {
    const { file } = year2026()
    expect(examFileSchema.parse(JSON.parse(JSON.stringify(file)))).toEqual(file)
    // An exam-only file, so nothing else in it is wrong: only the code's format.
    const badCode = examFileSchema.safeParse({
      ...file,
      tracks: [],
      groups: [],
      exams: [{ examCode: "12345", nameIt: "x", nameEn: "x" }],
    })
    expect(badCode.success ? [] : badCode.error.issues.map((issue) => issue.path.join("."))).toEqual([
      "exams.0.examCode",
    ])
  })

  it("refuses a file the data migration couldn't load", () => {
    const { file } = year2026()
    const problems = (changed: ExamFile) => {
      const result = examFileSchema.safeParse(changed)
      return result.success ? [] : result.error.issues.map((issue) => issue.message)
    }
    const withoutAnalisi = file.exams.filter((e) => e.examCode !== "082740")
    expect(problems({ ...file, exams: withoutAnalisi })).toEqual(["Track 531 IT1 year 1 lists unknown exam 082740"])
    const [first, second] = file.exams
    if (!first || !second) throw new Error("Expected at least two exams in the fixture")
    const duplicates = [second, first, second]
    expect(problems({ ...file, exams: [...file.exams, ...duplicates] })).toEqual(
      duplicates.map((exam) => `Exam ${exam.examCode} is listed twice`)
    )
    const withoutTaba = file.groups.filter((g) => g.groupCode !== "TABA")
    expect(problems({ ...file, groups: withoutTaba })).toEqual(["Track 531 IT1 lists unknown group 5653"])
    const edited = (change: (track: ExamFile["tracks"][number]) => ExamFile["tracks"][number]) => ({
      ...file,
      tracks: file.tracks.map((t) => (t.courseCode === 1021 && t.trackCode === "C2" ? change(t) : t)),
    })
    expect(problems(edited((t) => ({ ...t, sameAs: "C3" })))).toEqual([
      "Track 1021 C2 is the same as C3, which isn't a track of its own",
    ])
    expect(problems(edited((t) => ({ ...t, groups: [5653] })))).toEqual([
      "Track 1021 C2 is the same as another and has rows",
    ])
    const enhanceOwn = file.groups.map((g) => (g.groupCode === "TAB ENHANCE" ? { ...g, crossProgramme: false } : g))
    expect(problems({ ...file, groups: enhanceOwn })).toEqual([
      "Group 5683 is taught by another university but isn't cross-programme",
    ])
    const it1 = file.tracks.find((t) => t.trackCode === "IT1")
    const strayRef = {
      ...file,
      tracks: file.tracks.map((t) => (t === it1 ? { ...t, groups: [] } : t)),
    }
    expect(problems(strayRef)).toEqual(["Track 531 IT1 year 2 refers to group 5653, not listed"])
  })

  it("refuses numbers too large for the tables' integer and smallint columns", () => {
    const { file } = year2026()
    const valid = (changed: ExamFile) => examFileSchema.safeParse(changed).success
    const withCourse = (courseCode: number) => ({
      ...file,
      tracks: file.tracks.map((t, i) => (i === 0 ? { ...t, courseCode } : t)),
    })
    const withSections = (sections: number | null) => ({
      ...file,
      groups: file.groups.map((g, i) => (i === 0 ? { ...g, exams: g.exams.map((e) => ({ ...e, sections })) } : g)),
    })
    const taba = file.groups.find((g) => g.groupCode === "TABA")?.groupId
    const withTabaId = (groupId: number) => ({
      ...file,
      groups: file.groups.map((g) => (g.groupId === taba ? { ...g, groupId } : g)),
      tracks: file.tracks.map((t) => ({
        ...t,
        groups: t.groups.map((id) => (id === taba ? groupId : id)),
        years: t.years.map((y) => ({ ...y, groups: y.groups.map((id) => (id === taba ? groupId : id)) })),
      })),
    })
    expect(valid(withCourse(2 ** 31))).toBe(false)
    expect(valid(withSections(32_768))).toBe(false)
    expect(valid(withTabaId(2 ** 31))).toBe(false)
    expect(valid(withCourse(2 ** 31 - 1))).toBe(true)
    expect(valid(withSections(32_767))).toBe(true)
    expect(valid(withSections(null))).toBe(true)
    expect(valid(withTabaId(2 ** 31 - 1))).toBe(true)
    // The SQL is written only from a file the schema accepts.
    expect(() => examsMigrationSql(withCourse(2 ** 31))).toThrow()
  })

  it("refuses text with Drizzle's statement separator, which would cut a statement in two", () => {
    const { file } = year2026()
    const marker = "ANALISI --> statement-breakpoint 1"
    const issues = (changed: ExamFile) => {
      const result = examFileSchema.safeParse(changed)
      return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`)
    }
    const renamed = (nameIt: string) => ({ ...file, exams: file.exams.map((e, i) => (i ? e : { ...e, nameIt })) })
    const separator = 'contains "--> statement-breakpoint"'
    expect(issues(renamed(marker))).toEqual([`exams.0.nameIt: ${separator}`])
    const inGroup = {
      ...file,
      groups: file.groups.map((g, i) =>
        i ? g : { ...g, groupCode: marker, exams: g.exams.map((e, j) => (j ? e : { ...e, campus: marker })) }
      ),
    }
    expect(issues(inGroup)).toEqual([`groups.0.groupCode: ${separator}`, `groups.0.exams.0.campus: ${separator}`])
    expect(() => examsMigrationSql(renamed(marker))).toThrow()
    // Apostrophes are fine: every literal ends in the statement it starts in, split as Drizzle splits it.
    const sql = examsMigrationSql(renamed("DELL'ANALISI MATEMATICA"))
    expect(sql).toContain("'DELL''ANALISI MATEMATICA'")
    for (const statement of sql.split("--> statement-breakpoint"))
      expect(
        statement
          .split("\n")
          .filter((line) => !line.startsWith("--"))
          .join("\n")
          .split("'").length % 2
      ).toBe(1)
  })

  it("refuses NUL characters in text before writing migration SQL", () => {
    const { file } = year2026()
    const nameIt = "L'UNIVERSITÀ"
    const changed = {
      ...file,
      exams: file.exams.map((exam, i) => (i ? exam : { ...exam, nameIt: `${nameIt}\0` })),
      groups: file.groups.map((group, i) =>
        i ? group : { ...group, exams: group.exams.map((exam, j) => (j ? exam : { ...exam, languages: ["i\0t"] })) }
      ),
    }
    const result = examFileSchema.safeParse(changed)
    expect(result.success ? [] : result.error.issues.map((issue) => issue.path.join("."))).toEqual([
      "exams.0.nameIt",
      "groups.0.exams.0.languages.0",
    ])
    expect(() => examsMigrationSql(changed)).toThrow("contains a NUL character")
    const renamed = { ...file, exams: file.exams.map((exam, i) => (i ? exam : { ...exam, nameIt })) }
    expect(examsMigrationSql(renamed)).toContain("'L''UNIVERSITÀ'")
  })

  it("refuses unpaired UTF-16 surrogates before writing migration SQL", () => {
    const file: ExamFile = {
      academicYear: 2026,
      exams: [{ examCode: "062369", nameIt: "L'UNIVERSITÀ 😀", nameEn: "UNIVERSITY" }],
      tracks: [],
      groups: [],
    }
    const changed = {
      ...file,
      exams: file.exams.map((exam) => ({ ...exam, nameEn: "A\udc00B" })),
      tracks: ["A\ud800B", "A\ud801B"].map((trackCode) => ({
        courseCode: 1036,
        trackCode,
        name: "Digital Construction",
        sameAs: null,
        years: [],
        groups: [],
      })),
    }
    const result = examFileSchema.safeParse(changed)
    expect(result.success ? [] : result.error.issues.map((issue) => issue.path.join("."))).toEqual([
      "exams.0.nameEn",
      "tracks.0.trackCode",
      "tracks.1.trackCode",
    ])
    expect(() => examsMigrationSql(changed)).toThrow("contains an unpaired UTF-16 surrogate")
    expect(examsMigrationSql(file)).toContain("'L''UNIVERSITÀ 😀'")
  })

  it("refuses a table with more rows than its smallint position can number", () => {
    const { file } = year2026()
    const valid = (changed: ExamFile) => examFileSchema.safeParse(changed).success
    const withGroupRows = (n: number) => ({
      ...file,
      groups: file.groups.map((g, i) => (i === 0 ? { ...g, exams: Array.from({ length: n }, () => g.exams[0]) } : g)),
    })
    const withYearRows = (n: number) => ({
      ...file,
      tracks: file.tracks.map((t, i) =>
        i === 0
          ? {
              ...t,
              years: t.years.map((y, j) => (j ? y : { ...y, exams: Array.from({ length: n }, () => y.exams[0]) })),
            }
          : t
      ),
    })
    // Positions 0 through 32,767.
    expect(valid(withGroupRows(32_768))).toBe(true)
    expect(valid(withYearRows(32_768))).toBe(true)
    expect(valid(withGroupRows(32_769))).toBe(false)
    expect(valid(withYearRows(32_769))).toBe(false)
    expect(() => examsMigrationSql(withGroupRows(32_769))).toThrow()
  })

  it("refuses CFU values the tables' real columns can't store", () => {
    const { file } = year2026()
    const valid = (changed: ExamFile) => examFileSchema.safeParse(changed).success
    // The first row of a group, and of a track's year.
    const withGroupCfu = (cfu: number) => ({
      ...file,
      groups: file.groups.map((g, i) =>
        i === 0 ? { ...g, exams: g.exams.map((e, j) => (j ? e : { ...e, cfu })) } : g
      ),
    })
    const withYearCfu = (cfu: number) => ({
      ...file,
      tracks: file.tracks.map((t, i) =>
        i === 0
          ? {
              ...t,
              years: t.years.map((y, j) => (j ? y : { ...y, exams: y.exams.map((e, k) => (k ? e : { ...e, cfu })) })),
            }
          : t
      ),
    })
    for (const edit of [withGroupCfu, withYearCfu]) {
      // Too large for a real, or so small it would be stored as 0.
      for (const cfu of [1e100, 3.5e38, 1e-50, -1]) expect(valid(edit(cfu))).toBe(false)
      for (const cfu of [0, 7.5, 12, 3.4028234e38, 1e-40]) expect(valid(edit(cfu))).toBe(true)
    }
    expect(() => examsMigrationSql(withGroupCfu(1e100))).toThrow()
  })

  it("dedupes class sections that list the same rows in another order", () => {
    const c1 = italianOnly(manifesto("2026-1021-C1-IT"))
    const c2 = italianOnly(manifesto("2026-1021-C2-IT"))
    const reversed = { ...c2, sections: c2.sections.map((s) => ({ ...s, rows: [...s.rows].reverse() })) }
    const { file } = buildExamFile(2026, [c1, reversed])
    expect(file.tracks.map((t) => [t.trackCode, t.sameAs])).toEqual([
      ["C1", null],
      ["C2", "C1"],
    ])
    // A row that differs keeps the track apart.
    const changed = {
      ...c2,
      sections: c2.sections.map((s, i) =>
        i === 0 ? { ...s, rows: s.rows.map((r) => ({ ...r, cfu: r.cfu + 1 })) } : s
      ),
    }
    expect(buildExamFile(2026, [c1, changed]).file.tracks.map((t) => t.sameAs)).toEqual([null, null])
  })

  it("settles a year's reference to a group its own page doesn't list", () => {
    const taba = italianOnly(manifesto("2026-531-IT1-IT"))
    // Another course's track, whose page lists only the year tables.
    const yearsOnly = {
      ...taba,
      courseCode: 528,
      track: { trackCode: "IT2", name: "IT2" },
      sections: taba.sections.filter((s) => s.kind === "year"),
    }
    const listedElsewhere = buildExamFile(2026, [taba, yearsOnly])
    const it2 = listedElsewhere.file.tracks.find((t) => t.trackCode === "IT2")
    expect(it2).toMatchObject({ courseCode: 528, sameAs: null, groups: [5653] })
    expect(it2?.years[1]?.groups).toEqual([5653])
    expect(listedElsewhere.warnings).toEqual(["Group 5653 (TABA) is listed by courses 528, 531"])
    const listedNowhere = buildExamFile(2026, [yearsOnly])
    expect(listedNowhere.file.tracks[0]?.groups).toEqual([])
    expect(listedNowhere.file.tracks[0]?.years[1]?.groups).toEqual([])
    expect(listedNowhere.warnings).toEqual(["528 IT2 refers to group 5653, which no page lists: left out"])
  })

  it("refuses a year reference when the group ID belongs to a different code", () => {
    const it1 = italianOnly(manifesto("2026-531-IT1-IT"))
    const t2a = italianOnly(manifesto("2026-542-T2A-IT"))
    const mismatched = {
      ...it1,
      sections: it1.sections.map((section) =>
        section.kind === "year" && section.studyYear === 2
          ? { ...section, groups: [{ groupCode: "TABA", groupId: 5683 }] }
          : section
      ),
    }
    expect(() => buildExamFile(2026, [mismatched, t2a])).toThrow(
      '531 IT1 year 2 refers to group 5683 as "TABA", but it is listed as "TAB ENHANCE"'
    )
  })

  it("keeps a cross-programme table once across ids when it's the same, and reports what differs", () => {
    const base = italianOnly(manifesto("2026-542-T2I-IT"))
    const other = withIds(base, 999, "X1", { "TAB ENHANCE": 9000, "SOFT SKILLS": 9001 })
    const changed = {
      ...other,
      sections: other.sections.map((s) =>
        s.kind === "group" && s.groupCode === "SOFT SKILLS" ? { ...s, rows: s.rows.slice(1) } : s
      ),
    }
    const { file, warnings } = buildExamFile(2026, [base, changed])
    expect(file.groups.filter((g) => g.groupCode === "TAB ENHANCE").map((g) => g.groupId)).toEqual([5683])
    expect(file.tracks[1]?.groups).toEqual([5604, 9001, 5683])
    expect(file.groups.filter((g) => g.groupCode === "SOFT SKILLS").map((g) => g.groupId)).toEqual([5605, 9001])
    expect(warnings).toContain("Cross-programme group SOFT SKILLS has different tables: 5605, 9001")
    // DOT kept its id in both: a group another course lists too is only a warning when it isn't cross-programme.
    expect(warnings.some((w) => w.includes("listed by courses"))).toBe(false)
    const taba = italianOnly(manifesto("2026-531-IT1-IT"))
    const shared = buildExamFile(2026, [taba, { ...taba, courseCode: 528 }])
    expect(shared.warnings).toContain("Group 5653 (TABA) is listed by courses 528, 531")
  })

  it("finds a track the same as another once their cross-programme groups have one id", () => {
    const base = italianOnly(manifesto("2026-542-T2I-IT"))
    const alias = withIds(base, 542, "X1", { "TAB ENHANCE": 9000 })
    const { file, warnings } = buildExamFile(2026, [base, alias])
    expect(file.tracks.map((t) => [t.trackCode, t.sameAs, t.years.length, t.groups.length])).toEqual([
      ["T2I", null, 2, 3],
      ["X1", "T2I", 0, 0],
    ])
    expect(file.groups.filter((g) => g.groupCode === "TAB ENHANCE").map((g) => g.groupId)).toEqual([5683])
    expect(warnings).toEqual([])
    // A different table keeps its own id, and the track its own rows.
    const enhance = alias.sections.findIndex((s) => s.kind === "group" && s.groupCode === "TAB ENHANCE")
    const changed = {
      ...alias,
      sections: alias.sections.map((s, i) => (i === enhance ? { ...s, rows: s.rows.slice(1) } : s)),
    }
    const apart = buildExamFile(2026, [base, changed])
    expect(apart.file.tracks[1]).toMatchObject({ trackCode: "X1", sameAs: null })
    expect(apart.file.tracks[1]?.groups).toContain(9000)
    expect(apart.warnings).toContain("Cross-programme group TAB ENHANCE has different tables: 5683, 9000")
  })

  it("refuses pages from another year or the same track twice", () => {
    const page2024 = italianOnly(manifesto("2024-358-I3I-IT"))
    expect(() => buildExamFile(2026, [page2024])).toThrow(/is from 2024, not 2026/)
    expect(() => buildExamFile(2024, [page2024, page2024])).toThrow(/358 I3I appears twice/)
    expect(buildExamFile(2024, [page2024]).file.groups.map((g) => g.groupCode)).toEqual([
      "TABREC",
      "TABAUT",
      "TABINF",
      "TABING",
      "TABTLC",
    ])
  })

  it("reports new, renamed and removed exams by code", () => {
    const exam = (examCode: string, nameIt: string, nameEn = nameIt) => ({ examCode, nameIt, nameEn })
    const file = (exams: ExamFile["exams"]): ExamFile => ({ academicYear: 2026, exams, tracks: [], groups: [] })
    const diff = diffExamFiles(
      file([exam("000001", "INDUSTRY 4.0"), exam("000002", "GONE"), exam("000003", "SAME")]),
      file([exam("000001", "INDUSTRY 5.0"), exam("000003", "SAME"), exam("000004", "NEW")])
    )
    expect(diff.added.map((e) => e.examCode)).toEqual(["000004"])
    expect(diff.removed.map((e) => e.examCode)).toEqual(["000002"])
    expect(diff.renamed).toEqual([{ before: exam("000001", "INDUSTRY 4.0"), after: exam("000001", "INDUSTRY 5.0") }])
    expect(diffExamFiles(null, file([exam("000001", "A")])).added).toHaveLength(1)
  })

  it("writes the file one exam and one row per line", () => {
    const { file } = year2026()
    const text = formatExamFile(file)
    expect(examFileSchema.parse(JSON.parse(text))).toEqual(file)
    const lines = text.split("\n")
    expect(lines).toContain(
      '    {"examCode":"082740","nameIt":"ANALISI MATEMATICA 1","nameEn":"MATHEMATICAL ANALYSIS 1"},'
    )
    expect(lines).toContain(
      '            {"examCode":"063764","sections":null,"languages":[],"campus":null,"type":"V","period":"S1","cfu":12,"optional":false},'
    )
    // A group's rows and a track's lists of ids too; a copy of another track is one line.
    expect(lines.filter((line) => line.includes('{"examCode":"085900","sections":'))).toHaveLength(1)
    expect(lines).toContain(`      "groups": [${file.tracks[1]?.groups.join(",")}]`)
    expect(lines.filter((line) => line.includes('"sameAs":"C1"'))).toEqual([
      '    {"courseCode":1021,"trackCode":"C2","name":"Design della comunicazione 2","sameAs":"C1","years":[],"groups":[]},',
    ])
    // Under a third of the lines `JSON.stringify(file, null, 2)` takes (a sixth on full pages, with more rows).
    expect(lines.length * 3).toBeLessThan(JSON.stringify(file, null, 2).split("\n").length)
    expect(text.endsWith("}\n")).toBe(true)
  })

  it("writes a migration that replaces one academic year's rows", () => {
    const { file } = year2026()
    const sql = examsMigrationSql(file)
    const statements = sql.split("--> statement-breakpoint")
    expect(statements[0]).toContain('DELETE FROM "polimi_track_groups" WHERE "academic_year" = 2026;')
    expect(sql.match(/DELETE FROM/g)).toHaveLength(6)
    expect(sql).not.toMatch(/academic_year" (<>|!=|<|>)/)
    expect(sql).toContain("(2026, '052928', 'LABORATORIO DI CONSERVAZIONE DELL''EDILIZIA STORICA', ")
    // C2 points to C1, so it comes after it.
    const tracks = statements.find((s) => s.includes('INSERT INTO "polimi_tracks"')) ?? ""
    expect(tracks.indexOf("'C1'")).toBeLessThan(tracks.indexOf("'C2', 'Design della comunicazione 2', 'C1'"))
    expect(sql).toContain("(2026, 5683, 'TAB ENHANCE', true, true)")
    expect(sql).toContain("(2026, 1036, '***', 2, 1, '063764', NULL, array[]::text[], NULL, 'V', 'S2', 12, false)")
    expect(sql).toContain("(2026, 542, 'T2I', 5683, array[2]::integer[])")
    expect(sql).toContain("(2026, 542, 'T2A', 5759, array[]::integer[])")
    expect(examsMigrationSql({ academicYear: 2025, exams: [], tracks: [], groups: [] })).not.toContain("INSERT")
  })
})
