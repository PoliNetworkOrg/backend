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
| Titles, tags, links and labels of the groups we list | Yes | What the directory already stores to work. Titles may also go to a language model, [within limits](#titles-sent-to-a-language-model) |
| Clicks on `polinet.cc/g/<code>` | Yes, as a daily total per group | See [Clicks](#clicks-on-polinetcc) |
| Use of the website | Yes, as anonymous counts | Counts approved, how to collect them still open; see [Website](#website-usage) |
| The course a student picks on the website | Yes, in their browser | See [Remembered course](#remembered-course) |
| Telegram member counts, joins, leaves, messages, active authors | **No** | Not even as daily totals per group |
| Who is in which group, or groups with members in common | **No** | |
| The bot's command log (`command_execution`), moderation data, stored messages | **No** | Kept for moderation and operation only |
| Technical logs (IP address, user agent, pages) | **No** | Kept 30 days for security; never mined for statistics |

The bot still searches and shows groups: answering a request is not collecting data. It must not store, count or add to
telemetry what people search for or choose, and must not message people to recommend groups based on what they joined.

### Why not Telegram, even in aggregate

**The GDPR would allow it.** A total that singles nobody out is anonymous and outside the regulation (Recital 26). Making
it from personal data is still processing, but statistics are presumed compatible with the original purpose (Art. 5(1)(b)
and 89(1), Recitals 50 and 162). People must be told first (Art. 13(3)), and today the policy gives moderation as the only
purpose for Telegram data.

**Telegram's terms are the problem,** because they limit "data", not only personal data:

- [Bot developer terms](https://telegram.org/tos/bot-developers), section 4.3: no use of a bot to "collect, store, aggregate
  or process data beyond what is essential for the operation of your services".
- The same terms, section 5.2: a bot can't use its privileges for "actions that diverge from the purposes under which the
  privileges were originally obtained". Ours are given to moderate.
- [Content licensing terms](https://telegram.org/tos/content-licensing): data is licensed "solely to the extent strictly
  required to operate the relevant service".

It is a grey area rather than a clear ban. Telegram's [standard bot policy](https://telegram.org/privacy-tpa), section 4.4,
lets bots collect "anonymized diagnostics or usage statistics", but it doesn't apply to bots with a policy of their own, and
the developer terms prevail over any policy. A count that helps run the bot is easier to defend than one that ranks groups
on a website, and no policy text makes a ranking "essential". The worst case is Telegram closing the bots that moderate
every group. The Direttivo chose to stay well clear of the line.

## Rules for anonymous counts

A count is anonymous when nobody can be singled out from it, by us included (GDPR, Recital 26). So a counter:

- stores totals only: no IP address, user agent, account, visitor id, or hash of any of them. A hash of an IP address is
  pseudonymous, so it is still personal data, even if it is deleted after a day;
- covers a whole day (Europe/Rome), never an hour or the time of a click;
- is not split by country, course or anything else about the visitor, since small groups make tiny cells;
- sets no cookie, and stores or reads nothing on the device to count. Doing so falls under Art. 122 of the Italian Privacy
  Code whether or not the data is personal. Counting on the server avoids the question;
- runs on our own servers, without third-party analytics;
- has no expiry, because the GDPR limits only data that identifies people (Art. 5(1)(e)). Once a year, check that it still
  can't single anyone out;
- is used for ranking and for internal reports. Public pages show only coarse labels ("popular"), given from 10 clicks up,
  and never the number.

Something that does not fit, such as unique visitors, is not an anonymous count: it needs its own decision first.

### Clicks on polinet.cc

Since PoliNetworkOrg/polinet.cc#61, polinet.cc keeps one total per link and day, and only the day of the last click. The
backend will read the totals of the `g` namespace once a night (PoliNetworkOrg/backend#214, not built yet). Clicks cover
WhatsApp groups too, and they are not joins: nobody can tell whether the person entered the group.

A link may carry a tag from a fixed list saying which part of the **website** showed it (`web-search`, `web-course`,
`web-popular`), never the course or anything about the visitor. Links the bot hands out carry no tag. The published policy
lists everything we store about clicks, and tags aren't in it: [change it](#still-to-publish) before counting them.

Telegram and WhatsApp stay reachable directly where that is better for people: links are never rerouted just to count them.

An earlier proposal, PoliNetworkOrg/polinet.cc#29, was closed because it did not meet the rules above: it had hourly and
country counts, and a unique-visitor estimate from a hash of IP address and user agent kept 24–48 hours.

### Website usage

Nothing is measured today. Before adding a count, answer four questions: which decision would it change, what is the
coarsest number that still answers it, could it single someone out, and do we already have it?

**Approved in December 2026,** not built yet. PoliNetworkOrg/web#349 plans how to collect them, with an existing tool or a
counter of our own:

| Count, per day | Question it answers |
| --- | --- |
| Searches, and searches without results | Does search work? With clicks from `web-search`, how often it leads somewhere |
| Searches that match an exam or course in Polimi's catalogue but no group | Which groups are missing |
| Views of each kind of page, in Italian and in English | Which sections and translations deserve work |
| Yes or no to "Hai trovato quello che cercavi?", if the person answers | Is the site useful |

- **Never store the text of a search.** People type anything, names included. Only a match with the public catalogue is
  counted, under the catalogue's code; the rest goes into one "other" total. Today the text is part of the request's URL,
  which the reverse proxy logs for 30 days; PoliNetworkOrg/web#349 moves it out of there first.
- **Count on the server,** in the requests the site already receives. A script that makes the browser report usage falls
  under the same rule as cookies (EDPB Guidelines 2/2023, paragraph 33). Moves between pages that need no data from the
  server aren't seen, so page views are an underestimate, good for comparisons.

**Not worth it:**

| Data | Why not |
| --- | --- |
| Unique or returning visitors, paths through the site | Need an identifier, so personal data or consent, and change no decision of ours |
| Country, device, browser, hour | Split small numbers into identifiable ones; the audience and the design don't depend on them |
| Where visitors come from | A separate polinet.cc link per poster or post answers it better |
| Which courses students remember | Close to profiling, and clicks per group already show demand |

### Titles sent to a language model

`scripts/group-suggestions/llm.ts` (PoliNetworkOrg/backend#210) sends titles of listed groups to the provider of a language
model, to find which exam or course they are about. A maintainer runs it by hand.

- **Only titles without personal data go**, with our campus and language labels and Polimi's catalogue. So the provider is
  not a recipient of personal data, and the policy doesn't name it.
- **The filter fails closed**: a title with a word that isn't in the catalogue or on a short fixed list stays here, because
  it can be a name. Only two or three capitals next to a known word may go, as in "Economia PJ-ZZZ". The maintainer reads
  the exact payload right before the requests, and lists what else must stay. A group added or renamed in between has only
  the filter.
- **Sending anything more** (titles that may name people, descriptions, messages) makes the provider a processor. It needs
  a contract, a basis for the transfer to the US and a change to the policy first, through the Direttivo.

### Remembered course

A student can save their course in the browser's `localStorage` by asking for it ("Questo è il mio corso"). Storing what
the person asked to store needs no consent. The browser sends the course in request bodies to build the page, never in a
URL. The website passes it to `groups.recommend` inside the cluster, and the backend neither stores nor logs it. It is not
counted.

## Consent

There is no consent-based profiling, and no code should prepare for it. If it is ever proposed, it comes with:

- evidence that enough people would opt in, and what it would give students that anonymous counts do not;
- a separate, unticked choice, with the same service for those who refuse, and withdrawal as easy as consent (GDPR, Art. 7);
- its own section in the policy, a retention period, deletion on withdrawal and an assessment of whether an impact
  assessment (Art. 35) is needed;
- data from our own services only. Consent does not reopen rule 1.

## Privacy policy

The [policy](https://polinetwork.org/privacy) is in the web repository, `src/i18n/messages/{it,en}/privacy.json`; the
Italian text prevails. Every change also updates `UPDATED` in `src/components/privacy/policy.tsx`.

`purposes.noMarketing` ("not used for marketing or profiling") and `automated.rules` stay true and stay as they are.

### Published

On 26 December 2026, with PoliNetworkOrg/web#350:

| Text | What it says | What it allows |
| --- | --- | --- |
| `cookies.clicks` | Clicks on polinet.cc links are counted anonymously and without cookies: the total, each day's and the day of the last | PoliNetworkOrg/polinet.cc#61, PoliNetworkOrg/backend#214 |
| `retention.items.clicks` | The counts have no time limit | The same |
| `retention.items.profiles` | Telegram profiles are kept for 365 days after the last activity the bots record, or as long as a moderation measure or a temporary permission needs them | The switch `tg-users-cleanup` (PoliNetworkOrg/backend#297), PoliNetworkOrg/telegram#202 |

The profile period is a promise: it holds only while the switch `tg-users-cleanup` is on in production. The
cleanup then keeps a profile past 365 days only while a moderation record names the person, as the target or the
moderator, or while a grant of theirs is active or scheduled, as the policy says.

### Still to publish

Each change is published before its feature goes live, even when the two are released together:

| Text | Change | Before |
| --- | --- | --- |
| `cookies.technical` | Add Cloudflare's security cookie, [text below](#cloudflares-cookie) | PoliNetworkOrg/polinetwork-cd#41 |
| `cookies.preferences` | Add the chosen course, [text below](#chosen-course) | PoliNetworkOrg/web#332 |
| `cookies.clicks` | Add which part of the website showed the link | Counting tags, if they are built (PoliNetworkOrg/backend#214) |
| `cookies`, `retention.items` | Add the anonymous counts of the website. The text depends on how they are collected | PoliNetworkOrg/web#349 |
| `data.telegram`, `purposes.items` | Add the anonymous daily totals for the moderation service, if they stay | The outcome of PoliNetworkOrg/backend#298 |

#### Cloudflare's cookie

Replaces the first sentence of `cookies.technical`. Check "a few hours" against the challenge passage set in Cloudflare.

- IT: `I servizi usano solo cookie tecnici: quelli necessari per accedere all’account e mantenere attiva la sessione e, per
  chi apre il link di un gruppo su polinet.cc, il cookie di sicurezza di Cloudflare (cf_clearance), che ricorda per alcune
  ore che la verifica contro gli accessi automatici è stata superata.`
- EN: `The services only use technical cookies: those needed to sign in to the account and keep the session active and, for
  those who open a group’s link on polinet.cc, Cloudflare’s security cookie (cf_clearance), which remembers for a few hours
  that the check against automated access was passed.`

#### Chosen course

Replaces the first sentence of `cookies.preferences`.

- IT: `Alcune preferenze, come il tema, la lingua, le aule preferite e il corso di studi scelto, vengono salvate solo nel
  browser dell’Interessato. Il corso scelto viene inviato ai server del Titolare solo per mostrare i gruppi corrispondenti,
  e non viene conservato.`
- EN: `Some preferences, such as the theme, the language, favourite classrooms and the chosen degree course, are stored only
  in the Data Subject’s browser. The chosen course is sent to the Controller’s servers only to show the matching groups, and
  is not kept.`

## Still to decide

Each point has its own issue, and what is written here holds until it is decided:

- **Telegram counts in the dashboard.** Messages per day in all groups (`tg_message_days`) and new Telegram users per day
  (`tg.users.getCreationHistory`) stay for now: they show how much there is to moderate, which is part of running the
  moderation service, and they never rank or compare groups. Whether they stay for good is discussed in
  PoliNetworkOrg/backend#298.
- **How to collect the website counts:** PoliNetworkOrg/web#349.

## References

- GDPR: Art. 5, 6, 7, 13, 35 and 89, Recitals 26, 50 and 162. Italian Privacy Code (D.Lgs. 196/2003): Art. 122.
- [Garante, guidelines on cookies and other tracking tools](https://www.garanteprivacy.it/home/docweb/-/docweb-display/docweb/9677876),
  10 June 2021, section 7.2: analytics count as technical only for aggregate statistics that single nobody out.
- [EDPB Guidelines 02/2026 on anonymisation](https://www.edpb.europa.eu/public-consultations/guidelines-022026-on-anonymisation_en)
  (draft for consultation, July 2026): paragraphs 38 (making data anonymous needs a legal basis), 58 and 81 (aggregates).
- EDPB Guidelines 2/2023 on Art. 5(3) of the ePrivacy Directive.
- Telegram: [bot developer terms](https://telegram.org/tos/bot-developers), sections 4, 4.3 and 5.2;
  [content licensing](https://telegram.org/tos/content-licensing); [standard bot policy](https://telegram.org/privacy-tpa).
