# Politecnico courses

The `polimi_courses` table holds Politecnico's degree courses, which People records point to (a person's course, and
through it their school and the CCS or school a student representative sits on). It is reference data, updated by hand
once a year, after Polimi publishes the next academic year's manifesti (usually in spring).

Our format is our own: the script reads the sources and writes a reviewed JSON file in `data/`, and a migration loads
it. Nothing else depends on the sources' formats.

## Sources

1. **Polimi's manifesti** (`onlineservices.polimi.it/manifesti`), the official list. For each school (AUIC, Design,
   ICAT, 3I) the search form lists every course of the academic year with its code (`k_corso_la`), level and
   regulation, and each course's page names its school, campuses, languages, active years and degree class.
2. **[PoliNetworkOrg/rankings-data](https://github.com/PoliNetworkOrg/rankings-data)**
   (`data/output/manifesti/all.json`): the courses the Rankings project scraped, by name, campus and manifesto link.
   Its codes that the year no longer offers are kept, inactive, with the details of the last year that offered them.

## Things to know

- **Two regulations.** Polimi moved its courses to a new regulation (D.M. 96/23, shown as `96/23`) with new codes. The
  older courses (`270`) stay listed, with their own codes, until their students finish: Ingegneria Informatica is 531
  (`96/23`) and 358 (`270`). Both are separate courses here; a person picks the one they're enrolled in.
- **Campuses.** One code can run on several campuses (Ingegneria Informatica: Milano Leonardo and Cremona); others
  have a code per campus, and their names say which (Ingegneria Gestionale - CR, Ingegneria Gestionale - BV).
- **Never deleted.** A course the year no longer offers stays in the file and the table with `active: false`, since
  records may point to it. The dashboard only offers active courses for new choices.
- **Study plans aren't courses.** Ingegneria Informatica Online (IOL) is a study plan of Ingegneria Informatica.

## Fetching the pages

The manifesti sit behind an AWS WAF JavaScript challenge: a plain request for a course page gets `HTTP 202` with
`x-amzn-waf-action: challenge` and an empty body. `fetch.ts` therefore reads the pages through a headless Chromium
([Playwright](https://playwright.dev), a dev dependency used only here), in `fetcher.ts`:

- it passes the challenge once in a real page, then asks for each page through the same browser context, so the WAF's
  cookie is reused and each page costs one request (when the cookie expires, the next page passes it again). The pages are the raw HTML the server sends, which the parsers in
  `src/polimi/manifesti.ts` read;
- one request at a time, at least 5 seconds apart, as `robots.txt` asks (`Crawl-delay: 5`), with a User-Agent that
  names PoliNetwork and this directory;
- only an `HTTP 200` with a body is a page. A challenge stops the run with an error that names the WAF; a `5xx` or a
  network error is tried again up to four times, waiting longer each time.

Other scripts that read Polimi's pages (the exam catalogue) import the same module: `openFetcher()` returns `get(url)`,
`post(url, form)` and `close()`.

Install the browser once per machine (it goes to `~/.cache/ms-playwright`); on a fresh Linux machine Chromium may also
need system libraries, `bunx playwright install-deps chromium`, which needs root:

```sh
bun install
bunx playwright install chromium
```

Options:

- `--cache` keeps every page `fetch.ts` reads in `scripts/polimi-courses/.cache/` (git-ignored) and reads it from
  there on the next run, so a re-run after a failure or a parser fix doesn't ask the site again. Delete the directory
  for fresh pages: a cached page never expires.
- `--plain` uses a plain `fetch` instead of the browser. It fails on the challenge, so it only tells whether the WAF is
  still there, and can't be combined with `--cache`.

## Yearly update

```sh
# 1. Build the year's file. One request every 5 seconds or so: about ten minutes with the previous year's file in
#    data/, up to half an hour without (each code no longer offered is looked up year by year).
bun scripts/polimi-courses/fetch.ts --year 2027 --cache

# 2. Review the summary it prints (added, removed, changed courses since last year) and the file's diff.

# 3. Create an empty migration and fill it from the file
bunx drizzle-kit generate --custom --name polimi_courses_2027_28   # needs the usual DB_* and ENCRYPTION_KEY env
bun scripts/polimi-courses/sql.ts scripts/polimi-courses/data/2027-28.json drizzle/00xx_polimi_courses_2027_28.sql
```

Open a pull request with the file and the migration. The migration inserts new courses, updates existing ones by code
and marks inactive every course the file doesn't list.

When a listed course's page can't be read, or a rankings-data code can't be read or found in any academic year since
2021, `fetch.ts` lists the problems, exits with status 1 and leaves the year's file as it was: an incomplete list would
mark the courses it missed inactive. The site answers 500 now and then, so running it again usually helps.

### When it fails

- **The WAF.** The run stops at the first page the WAF answers instead of the site, with a message that starts with
  `AWS WAF challenge instead of <url>` and the answer (`HTTP 202, x-amzn-waf-action: challenge, empty body`, or a
  `captcha` or `block` action). The pages never reached the parsers, so nothing about the markup is known. If the
  browser passes the challenge and gets it again for the same page, or can't pass it, the WAF may want a CAPTCHA from this network
  (it weighs the IP's reputation): try later, or from another network.
- **A markup change.** The pages arrive (`HTTP 200` with a body) but the parsers find nothing in them:
  `The manifesti don't offer <year> for school <id>`, a school with 0 courses, or many courses `listed, but its page
  shows no details`. Run with `--cache` and open the pages in `.cache/` to see what changed, then fix the parsers in
  `src/polimi/manifesti.ts` and their tests (`tests/polimi-manifesti.test.ts`, with pages saved in
  `tests/fixtures/polimi/`). A re-run with `--cache` reads the same pages again without asking the site.
- **The browser closed.** If Chromium crashes or is closed mid-run, the run stops at once with `The headless browser
  closed before <url>`: run it again (with `--cache`, the pages already read aren't asked for again).
- **Anything else** (a redirect, a `4xx`, a `200` with an empty body) shows as `<url>: HTTP <status>, ...` in the
  problems.

## Exam catalogue

The same manifesti list each course's exams: one page per track
(`ManifestoPublic.do?aa=<year>&k_cf=<school>&k_corso_la=<course>&k_indir=<track>&ac_ins=0&lang=IT|EN`), with the
exams by study year and in elective groups. The parsers are in `src/polimi/exams.ts` (tests in
`tests/polimi-exams.test.ts`, with trimmed pages from every school in `tests/fixtures/polimi/`). `exams.ts` crawls them
(the crawl itself is in `exam-crawl.ts`, tested with a fake site in `tests/polimi-exam-crawl.test.ts`); see "Yearly
exam update" below.

Like the courses, a year's catalogue is a reviewed JSON file (`examFileSchema`) that a data migration loads
(`examsMigrationSql`). The migration replaces every row of its academic year and leaves the other years alone, so
the last catalogue of the `270` courses (2024/25) and the current one (2026/27) are both kept.

A year's file is far bigger than a course file. From the pages read so far, 400 to 650 track pages make 3 to 5 MB (40
to 60 thousand lines) and a migration of 2 to 4 MB, in `INSERT`s of 500 rows; git stores each in under 0.5 MB.
`formatExamFile` writes one exam and one row per line, so a changed row is one changed line in `git diff`
(`JSON.stringify(file, null, 2)` would make 5 to 8.5 MB and 200 to 330 thousand lines). Biome leaves `data/exams/`
alone: it would split the lines longer than 120 characters. A first import is too large to read line by line: review
it through what the import prints (warnings, counts and the exams added, removed and renamed), and the later years
through their `git diff`.

The tables (`src/db/schema/polimi/index.ts`), all keyed by academic year:

- `polimi_exams`: one row per exam code, with `name_it` and `name_en`. Per year, so a renamed exam keeps its old name
  in the earlier years.
- `polimi_tracks`: one row per course and track (`k_indir`), `***` (the undiversified track) included. `same_as`
  points to a track of the same course that lists the same rows (Design's C1, C2…): read that track's rows.
- `polimi_track_exams`: the rows of a track's year tables. `study_year`, `position`, `campus`, `period`
  (`S1`, `S2`, `T1`–`T3` for trimesters, null for a whole year), `cfu`, `languages`, `type`, `sections` (Num Sez) and `optional` (one of several alternatives under one "CFU Gruppo").
- `polimi_exam_groups`: one row per elective group (Polimi's `idGruppo`), with `group_code` ("TABA", "TAB ENHANCE"),
  `cross_programme` and `external_provider`.
- `polimi_group_exams`: the rows of a group, with the same columns as a track's rows but no study year. A group is
  stored once, whichever tracks list it.
- `polimi_track_groups`: the groups a track lists. `study_years` are the years whose tables say "Insegnamenti a scelta
  dal Gruppo X" (empty when none does).

A course's exams by study year are its tracks' `polimi_track_exams`; its electives are the `polimi_group_exams` of its
`polimi_track_groups`, leaving out the cross-programme ones.

Things to know:

- **Codes.** `exam_code` is text: six digits with a leading zero. Name it `exam_code`/`examCode` (and `course_code`,
  `track_code`), never `code`: the audit log hides fields named `code`.
- **Cross-programme groups** (TAB ENHANCE, SOFT SKILLS, DOT, TABELLA SWT - …) are listed by many courses. They are
  stored once and flagged, so recommendations can keep them out of a course's own electives; TAB ENHANCE is also
  `external_provider` (taught by another university of the alliance), which recommendations leave out entirely.
- **The undiversified track.** AUIC and Design manifesti offer a track `***` that the course page's track list leaves
  out, and their later years and electives can be listed only there ("Nessun insegnamento … Offerta non
  diversificata"). `offersUndiversifiedTrack` tells from a track's page whether to read it too.
- **Duplicates are real.** The same code can be listed twice in a table (once per period), in a year table and in a
  group, and AUIC gives each section of a lab its own code under the same name.
- **A group can differ between tracks.** A group is stored once, so when tracks list the same `idGruppo` differently the
  first listing is kept and the run says so: compare the pages before accepting it. The only case so far is 2024/25's
  group 4925 (course 479): the exams are the same, and one track gives 059411 a campus (`BV`) where the other 13 show
  `--`. `BV` is what's stored.
- Tables that point to an exam (the planned group links) store its `exam_code` without a foreign key, so a year can be
  replaced.

### Yearly exam update

Run it after the course step (`fetch.ts`), once Polimi has published the next academic year's manifesti: they come out
in spring (the 2027/28 ones in spring 2027), and course pages need the new catalogue by September. `exams.ts` takes the
courses the year offers: from the year's course file, `data/<yyyy-yy>.json` (its active courses), or, for a year with
no course file of its own (2024/25), from that year's course list, the four schools' course selects in the manifesti
(four pages, the ones `fetch.ts` reads). For each course it reads:

1. the course page, for its track list;
2. each track's manifesto in Italian, then in English;
3. the undiversified track `***` too, when the course's manifesto offers it;
4. only the Italian page of a track that lists the same exams as an earlier track of its course (Design's class
   sections), with that track's English names: the file points the copy to it (`sameAs`).

Then it builds the year's file with `buildExamFile` and writes it to `data/exams/<yyyy-yy>.json`. The file goes in
`data/exams/`, not `data/`: `fetch.ts` reads every `data/<yyyy-yy>.json` as a course file.

It uses the same fetcher as `fetch.ts`, with its 5-second delay, which the script can't lower. Each page takes about
6.2 s, so 2026/27 (IT and EN) takes about 1.5 h and 2024/25 about 1 h. It logs pages done out of the total and the time
left. A page that can't be read or parsed is listed as a problem at the end, and the run goes on with the others. So is
a course page with no course card (an error or maintenance page served as a `200`), one of another year or cut short
(its track list says which tracks to read), a manifesto page with no study year
table (cut short), and one that shows another course when the year offers the one asked for: only a course named with `--courses` that the year doesn't offer is skipped. If
there is any problem, it writes nothing: a file missing some tracks would replace the year's rows with fewer. The WAF,
the browser closing and markup changes show as they do for the courses (see "When it fails"): the parsers and their
tests are in `src/polimi/exams.ts` and `tests/polimi-exams.test.ts`.

Options (`--help` lists them):

- `--cache <dir>` keeps every page there and reads it from there next time, so a run that stops (the WAF, the browser
  closing, a problem) starts again where it left off. Use `scripts/polimi-courses/.cache` (git-ignored), the same
  directory as `fetch.ts --cache`: the course pages and course selects are the same requests. A full year takes a few
  hundred MB. A page that came back wrong (no course card, no study year table, another course, track or year, markup
  the parsers can't read) is moved out of the cache into `<dir>/rejected/`, and the run says how many: the next run asks the site for
  those pages again. If it was a parser that was wrong, not the pages, fix it and move them back
  (`mv <dir>/rejected/*.html <dir>/`) instead of asking the site again. Delete the whole directory only for a fresh
  copy of every page.
- `--school auic,design,icat,3i`, `--courses 531,358` and `--regulation 96/23|270` choose part of the year, for
  example to split a long crawl into runs of under 2 hours. A run that reads fewer courses than the year offers is a
  part, whichever option narrowed it: it writes nothing but `--out` (never a file in `data/exams/`), shows no diff, and
  the file it writes says `"partial"` with what it holds. `sql.ts` refuses such a file, since its migration would
  delete the year's other rows. Give a part `--cache`, so that a last run puts the parts together.
- `--offline` reads every page from `--cache` and asks the site for none. It lists any page the cache doesn't have.
  This is how the parts become one file: after the last part, run the command again with `--offline` and without
  `--school`, `--courses` and `--regulation`.
- `--out <file>` writes the file somewhere else, for example a test run.

```sh
C=scripts/polimi-courses/.cache

# 1. 2026/27: every course the year offers. 3I has about 60% of the pages; split further with --courses if a run's
#    time left goes past 2 hours.
bun scripts/polimi-courses/exams.ts --year 2026 --cache $C --school 3i                # about 55 min
bun scripts/polimi-courses/exams.ts --year 2026 --cache $C --school auic,design,icat  # about 35 min
bun scripts/polimi-courses/exams.ts --year 2026 --cache $C --offline                  # seconds: data/exams/2026-27.json

# 2. 2024/25, the last full catalogue of the 270 courses, which groups made years ago still match. It has no course
#    file of its own: each run reads the 2024/25 course list first, and takes every course it offers (all 270).
bun scripts/polimi-courses/exams.ts --year 2024 --cache $C --school 3i                # about 35 min
bun scripts/polimi-courses/exams.ts --year 2024 --cache $C --school auic,design,icat  # about 25 min
bun scripts/polimi-courses/exams.ts --year 2024 --cache $C --offline                  # data/exams/2024-25.json
```

The 2024/25 course list may offer courses the newest course file doesn't have: `fetch.ts` knows the courses a year no
longer offers only from rankings-data and the previous course file, and some are in neither (3I's 422, Ingegneria della
Prevenzione e della Sicurezza nell'Industria di Processo). The run lists them (`In the 2024/2025 course list, not in the
course file`) and reads their exams all the same; `polimi_courses` has no row for them.

The 2024/25 file is imported once. After that, each spring only needs the new year's run (step 1 with the new year).

**Review.** The run prints:

- what to check (`To review:`): an exam with different names on different pages, a group listed with different
  exams, a cross-programme table that differs between courses, a group listed by several courses, or a year that
  refers to a group no page lists;
- the counts: exams, tracks (and how many are copies), groups (and how many are cross-programme);
- the diff with the file it is compared with: the year's own file when a run replaces it, or else the newest earlier
  year in `data/exams/` that holds at least 90% of the new file's courses. 2026/27 isn't compared with 2024/25, the
  `270` catalogue, which shares 27 of its 98 courses: the first 2026/27 run has nothing to compare with, and 2027/28
  compares with 2026/27. `+`
  is a new exam code, `-` an exam no longer listed, and `~` an exam renamed (`before -> after`, IT / EN).

From one year to the next, expect a few dozen added and removed exams and some renames. A whole course's exams among the
`-` lines means its pages were missed or its markup changed: look at its pages in the cache. Then skim the file's
`git diff`.

**Load it.** Write one migration per year file, as for the courses:

```sh
bunx drizzle-kit generate --custom --name polimi_exams_2026_27   # needs the usual DB_* and ENCRYPTION_KEY env
bun scripts/polimi-courses/sql.ts scripts/polimi-courses/data/exams/2026-27.json drizzle/00xx_polimi_exams_2026_27.sql
bunx drizzle-kit generate --custom --name polimi_exams_2024_25
bun scripts/polimi-courses/sql.ts scripts/polimi-courses/data/exams/2024-25.json drizzle/00xx_polimi_exams_2024_25.sql
```

`sql.ts` tells an exam file from a course file by its contents, and refuses a partial exam file. Each migration replaces only its own academic year's
rows, so the order of the two doesn't matter, and the 2024/25 rows stay when 2027/28 arrives. Open a pull request with
the year's file and its migration.
