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
