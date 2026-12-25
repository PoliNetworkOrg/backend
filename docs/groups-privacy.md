# Privacy of group search and recommendations

What data may be used to rank and recommend groups, and to learn whether those features work. It covers this backend, the
Telegram bot, the website and polinet.cc. The plan is PoliNetworkOrg/backend#45; the decision was recorded in
PoliNetworkOrg/backend#205 in December 2026, after the maintainer discussed it with the Direttivo.

## Decision

1. **Nothing is collected or derived from Telegram** to rank, recommend or measure groups: no profiling, and no
   aggregates either.
2. **Usage is measured on our own services only**, polinet.cc and the website, **and anonymously**.
3. **Profiling needs the person's explicit consent.** It is not planned, and is worth proposing only if enough people
   would opt in for the data to be significant.
4. **The privacy policy changes first.** Nothing new is collected before the policy that describes it is published.

Within these rules the maintainers decide, one feature at a time. Changing rule 1 goes back to the Direttivo.

## What may be used

| Data | Allowed | Notes |
| --- | --- | --- |
| Polimi's public catalogue (courses, exams) | Yes | No personal data |
| Titles, tags, links and labels of the groups we list | Yes | What the directory already stores to work |
| Clicks on `polinet.cc/g/<code>` | Yes, as a daily total per group | See [Clicks](#clicks-on-polinetcc) |
| Use of the website | Yes, as anonymous counts | What to count is still open; see [Website](#website-usage) |
| The course a student picks on the website | Yes, in their browser | See [Remembered course](#remembered-course) |
| Telegram member counts, joins, leaves, messages, active authors | **No** | Not even as daily totals per group |
| Who is in which group, or groups with members in common | **No** | |
| The bot's command log (`command_execution`), moderation data, stored messages | **No** | Kept for moderation and operation only |
| Technical logs (IP address, user agent, pages) | **No** | Kept 30 days for security; never mined for statistics |

The bot still searches and shows groups: answering a request is not collecting data. It must not store, count or add to
telemetry what people search for or choose, and must not message people to recommend groups based on what they joined.

### Why not Telegram, even in aggregate

The [Bot Platform developer terms](https://telegram.org/tos/bot-developers), section 4.3, forbid using a bot to "collect,
store, aggregate or process data beyond what is essential for the operation of your services". Our bots need group data
to moderate, which is also the only purpose the privacy policy gives for it. A ranking of groups is not essential to
that, so an aggregate without personal data can still break the terms. The Direttivo chose to stay well clear of the
line.

## Rules for anonymous counts

A count is anonymous when nobody can be singled out from it, by us included (GDPR, Recital 26). So a counter:

- stores totals only: no IP address, user agent, account, visitor id, or hash of any of them. A hash of an IP address is
  pseudonymous, so it is still personal data, even if it is deleted after a day;
- covers a whole day (Europe/Rome), never an hour or the time of a click;
- is not split by country, course or anything else about the visitor, since small groups make tiny cells;
- sets no cookie, and stores or reads nothing on the device to count. Doing so falls under Art. 122 of the Italian Privacy
  Code whether or not the data is personal. Counting on the server avoids the question;
- runs on our own servers, without third-party analytics;
- is used for ranking and for internal reports. Public pages show only coarse labels ("popular"), given from 10 clicks up,
  and never the number.

Something that does not fit, such as unique visitors, is not an anonymous count: it needs its own decision first.

### Clicks on polinet.cc

polinet.cc already keeps a running total per link (`click_count`) and the time of the last click. The backend reads the
totals of the `g` namespace once a night and stores the difference per group and day (PoliNetworkOrg/backend#214). It does
not read the time of the last click. Clicks cover WhatsApp groups too, and they are not joins: nobody can tell whether the
person entered the group.

A link may carry a tag from a fixed list saying which part of the **website** showed it (`web-search`, `web-course`,
`web-popular`), never the course or anything about the visitor. Links the bot hands out carry no tag.

Telegram and WhatsApp stay reachable directly where that is better for people: links are never rerouted just to count them.

PoliNetworkOrg/polinet.cc#29 proposes more: hourly and country counts, and a unique-visitor estimate from a hash of IP
address and user agent kept 24–48 hours. As it stands it does not meet the rules above.

### Website usage

Nothing is measured today. Each thing worth counting needs a question it answers, a row in the table above and a line in
the policy.

### Remembered course

A student can save their course in the browser's `localStorage` by asking for it ("Questo è il mio corso"). Storing what
the person asked to store needs no consent. The course travels in request bodies to build the page, and the backend neither
stores nor logs it. It is not counted.

## Consent

There is no consent-based profiling, and no code should prepare for it. If it is ever proposed, it comes with:

- evidence that enough people would opt in, and what it would give students that anonymous counts do not;
- a separate, unticked choice, with the same service for those who refuse, and withdrawal as easy as consent (GDPR, Art. 7);
- its own section in the policy, a retention period, deletion on withdrawal and an assessment of whether an impact
  assessment (Art. 35) is needed;
- data from our own services only. Consent does not reopen rule 1.

## Privacy policy

The policy is in the web repository, `src/i18n/messages/{it,en}/privacy.json`; the Italian text prevails. Changes these
features need:

| Text today | Change | Before |
| --- | --- | --- |
| `cookies.technical`: "no analytics or tracking tools" | Say that we count clicks on polinet.cc links and, once it exists, use of the website, anonymously and without cookies | Any new count. polinet.cc's running totals make it inaccurate already |
| `cookies.technical`: only cookies "needed to sign in" | Add Cloudflare's security cookie (`cf_clearance`), set after its check on `/g/*` | PoliNetworkOrg/polinetwork-cd#41 |
| `cookies.preferences`: theme, language, favourite classrooms | Add the chosen course, sent to build the page and not stored on our servers | PoliNetworkOrg/web#332 |
| `retention.items` | Add how long daily click totals are kept | PoliNetworkOrg/backend#214 |

`purposes.noMarketing` ("not used for marketing or profiling") and `automated.rules` stay true and stay as they are.

## Still to decide

- How long daily click totals are kept. Proposed: 400 days, so that one September can be compared with the next.
- What to count on the website, if anything.
- What to change in polinet.cc#29.
- Whether to keep `tg_message_days`, the number of messages per day in all groups together, shown in the dashboard's
  Overview since PoliNetworkOrg/backend#283. It is an aggregate of Telegram data, though it ranks and recommends nothing and
  names no group or person.

## References

- GDPR: Art. 6, 7 and 35, Recital 26. Italian Privacy Code (D.Lgs. 196/2003): Art. 122.
- [Garante, guidelines on cookies and other tracking tools](https://www.garanteprivacy.it/home/docweb/-/docweb-display/docweb/9677876),
  10 June 2021, section 7.2: analytics count as technical only for aggregate statistics that single nobody out.
- [Telegram Bot Platform developer terms](https://telegram.org/tos/bot-developers), sections 4 and 4.3.
