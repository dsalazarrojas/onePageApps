# Meeting Scheduler Embed — audit (2026-12-15)

Scope: the widget behind `preview.html?id=meeting_scheduler_embed--finance_business`,
i.e. `finance_business/meeting_scheduler_embed.js` (Cloudflare Worker + KV).

Method: ran the worker locally (`wrangler dev`, local KV) and drove the HTTP API the
same way the page does. Every line below is a request/response I made, not a code read.

## What it did before this change

| Step | Result |
|---|---|
| `GET /` | Renders "📅 Meeting Scheduler" with a **Calendar ID box**, an **Add Slots (admin)** JSON textarea, and a public slot list. No default calendar, so a first-time visitor sees "Load a calendar to see slots." |
| Pick a day/time | There is no calendar. Slots are a flat list of `new Date(s.datetime).toLocaleString()` rows. |
| Enter details | Name required, email optional, note optional. |
| Confirm | `alert('Booking confirmed!')`. Nothing else. The page reloads the list. |
| What the booker gets | One browser alert. No receipt, no reference, no email unless Resend keys are set (they are not on any deployed instance), no `.ics`, no cancel link. |
| What the host gets | Nothing push-based. Bookings sit in KV under `sched:bookings:<cal>`; the host must open `GET /bookings?cal=…` — which is **public and unauthenticated** and returns every booker's name, email and note. |
| Where the booking lives | Cloudflare KV, one JSON blob per calendar. Readable by anyone who knows/guesses the calendar id (default: `default`). |

## Failure states (tested)

| Case | Behaviour |
|---|---|
| Double-book, sequential | `409 Slot already booked` — correct. |
| Double-book, concurrent | **Structurally unsafe.** `bookSlot` does `get` → check → `put` on the same KV key with no compare-and-set, and KV is eventually consistent across colos. Two bookers in different colos can both read "free" and both get `200`. Locally (single process) 40 parallel requests produced 1 winner + 39×`409`, so the local test cannot prove safety — the production window is real but not reproducible in one colo. |
| Past date | **Accepted.** `POST /book` with a 2020 slot returned `200 ok`. Nothing filters the past. |
| Empty fields | Name required (400). Email never validated, so `"abc"` is stored and used as a Resend recipient. |
| Timezone | **Broken by design.** Slots are stored as naked local strings (`"2026-12-20T10:00"`). Every browser parses that as *its own* local time, so the same slot is 10:00 in Mexico City, 17:00 in Madrid, 04:00 in New York — and nothing on screen says which. No tz is stored, shown, or selectable. |
| Unauthenticated writes | `POST /slots` and `POST /cancel` need no key. Anyone can add slots to any calendar or cancel anyone's booking by slot id. |
| Email confirmation | Only if `RESEND_API_KEY`, `FROM_EMAIL`, `NOTIFICATION_EMAIL` are set. Not set anywhere → booker gets nothing, host gets nothing. |
| Mobile | No calendar, so no 360px layout to break — but the "Add Slots (admin)" textarea is the most prominent control on a phone. |
| Embed | No embed route. The only snippet the site generates is a bare `<iframe>` of the worker root — which renders the admin textarea inside the customer's page. |

## Verdict

The old widget was a KV demo, not a scheduling widget: no availability model, no
timezone, no receipt, no auth, and a double-booking race that KV cannot close.
It could not honestly be sold to a "scheduling widget" searcher.

## What this change does

Rewritten as `Scheduler` Durable Object (one instance per calendar) so
check-then-book is serialized — double-booking is now impossible, not unlikely.

- Availability is a weekly rule (days, window, lunch, duration, host timezone) and
  is generated per request, so past days disappear on their own.
- Slots are UTC instants; the booker sees them in their own timezone with the zone
  named, and can switch zones.
- Booking returns a receipt with a reference, an `.ics` download, and a cancel link.
- Admin (bookings list, CSV, config, cancel) requires `ADMIN_KEY`. There is no public
  bookings endpoint and no public write endpoint.
- `/embed` + `/embed.js` give a chrome-free, auto-resizing iframe.
- Emails stay optional and are reported per booking as sent/not sent — never claimed.

Still not there, and stated on the page: no reminders, no two-way Google/Outlook
calendar sync (only `.ics`), no payments, no round-robin/team calendars, no
recurring bookings, and no multi-host availability merge.

## Tested after the rewrite (2026-12-15)

Local (`wrangler dev`) and the deployed demo instance
`https://onepageapps-scheduler.dsalazar.workers.dev` (Durable Object, `ADMIN_KEY` set):

| Case | Result |
|---|---|
| Concurrent double-book | 20 parallel local + 15 parallel live requests on one slot → exactly one `200`, the rest `409 "Someone just took that time."` |
| Past slot (`20200101T1500Z`) | Rejected: `410`-style message "That time is no longer available." No booking written. |
| Weekend slot / off-grid time | Rejected server-side with "That time is outside the host availability." (found and fixed a bug where the weekday check lived only in availability, not in `book`) |
| Empty name / bad email | `400` with field-specific messages (`Please add your name.` / `That email address looks incomplete.`) |
| Timezone | Availability returned UTC instants; the same slot rendered 9:00 AM in `America/Mexico_City` and the booker's zone; receipt names both; host admin list in host time. |
| Private admin | `GET /api/admin/bookings?cal=demo` without key → `401`; with key → JSON + CSV. `POST /api/admin/config` without key → `401`. |
| Receipt + `.ics` | Receipt returns ref, title, host, start, duration, emailed flags; `/api/ics` returns a valid `BEGIN:VCALENDAR` with `DTSTART`/`DTEND` in UTC. |
| Cancel by reference | Receipt cancel → "Booking cancelled", slot `taken:false` again, stats `active` drops, `cancelled` increments. |
| Embed in a blank page | Loaded `/embed?cal=demo` from a separate origin (another local port): booked end to end inside the iframe; `embed.js` resized the frame from 1242px to 974px when the receipt replaced the board. |
| Mobile 360px | Full widget at 326px iframe width: no horizontal scroll, timezone row wraps under the host name, 2-column slot grid, 48px slot buttons and 42px calendar cells. Landing page at 360px: `scrollWidth === 360`. |
| Light / dark | Both rendered and inspected; `?theme=` and the host page's toggle both switch the iframe. |

Still not there, and stated on the page: no reminders, no two-way Google/Outlook
calendar sync (only `.ics`), no payments, no round-robin/team calendars, no
recurring bookings, and no multi-host availability merge.
