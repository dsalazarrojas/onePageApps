# Meeting Scheduler Embed

An embeddable booking calendar. You define weekly availability (days, a window, an optional lunch break, slot length and timezone); visitors pick a day and time in their own timezone, get a receipt with a reference, and can download an `.ics` file. Bookings go through a Durable Object (one instance per calendar), so a slot can never be booked twice.

## Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/` | Full-page scheduler UI |
| GET | `/embed?cal=ID` | Chrome-free widget for an iframe |
| GET | `/embed.js` | Auto-resize helper for the iframe |
| GET | `/admin?cal=ID&key=KEY` | Host page: availability, bookings, CSV, embed snippet |
| GET | `/api/availability?cal=ID` | Open slots for the next N days (UTC instants) |
| POST | `/api/book` | Book a slot, returns a receipt with `ref` |
| GET | `/api/receipt?cal=ID&ref=REF` | Receipt by reference (no email exposed) |
| POST | `/api/cancel` | Cancel with `ref`, or with `adminKey` / `slotId` |
| GET | `/api/ics?cal=ID&ref=REF` | Download the meeting as `.ics` |
| GET | `/api/stats?cal=ID` | Aggregate counts only (no names, no emails) |
| GET | `/api/health` | Shows whether the Durable Object binding and admin key exist |
| GET | `/api/admin/bookings?cal=ID&key=KEY` | Host bookings list; add `&format=csv` for CSV |
| POST | `/api/admin/config?cal=ID&key=KEY` | Save availability |
| POST | `/api/admin/reset?cal=ID&key=KEY` | Reset aggregate counters (`{"clear":true}` also deletes bookings) |

## Availability config

```json
{
  "cal": "discovery",
  "title": "Discovery call",
  "hostName": "Daniel",
  "note": "30 minutes, one on one.",
  "duration": 30,
  "timezone": "America/Mexico_City",
  "days": [1, 2, 3, 4, 5],
  "start": "09:00",
  "end": "17:00",
  "lunchStart": "13:00",
  "lunchEnd": "14:00",
  "daysAhead": 21,
  "minNoticeHours": 2
}
```

`days` uses JavaScript weekday numbers (`0` Sunday … `6` Saturday). Slots are generated in the host's timezone, stored as UTC instants, and validated again on `POST /api/book` — past, weekend and off-grid times are rejected server-side.

## POST /api/book

```json
{ "cal": "discovery", "slotId": "20261216T1500Z", "name": "Ada Lovelace", "email": "ada@example.com", "note": "Intro call", "tz": "Europe/Madrid" }
```

`name` is required; `email` is validated if present. A taken slot returns `409`.

## Embed snippet

```html
<iframe src="https://YOUR-WORKER.workers.dev/embed?cal=discovery"
        style="width:100%;border:0;height:720px"
        title="Book a meeting" loading="lazy"></iframe>
<script src="https://YOUR-WORKER.workers.dev/embed.js" async></script>
```

`embed.js` listens for the widget's height message and resizes the matching iframe. The widget also posts `{ type: "opa-scheduler", event: "booked" }` to the host page (no booker identity). `?theme=light` / `?theme=dark` forces a theme; without it the widget follows the visitor's system setting.

## Deploy

This worker needs a Durable Object binding, so it must be deployed with Wrangler (or a dashboard upload that includes the binding):

```bash
npx wrangler deploy -c meeting_scheduler_embed.wrangler.toml
npx wrangler secret put ADMIN_KEY
```

## Bindings

```toml
name = "meeting-scheduler"
main = "meeting_scheduler_embed.js"
compatibility_date = "2025-01-01"

[[durable_objects.bindings]]
name = "SCHEDULER"
class_name = "Scheduler"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["Scheduler"]
```

| Binding | Required | Purpose |
|---------|----------|---------|
| `SCHEDULER` | yes | Durable Object namespace; one instance per calendar, holds config and bookings |
| `ADMIN_KEY` | yes | Secret gating `/admin` and `/api/admin/*` |
| `RESEND_API_KEY` | no | Enables confirmation emails through Resend |
| `FROM_EMAIL` / `FROM_NAME` | no | Sender for those emails |
| `NOTIFICATION_EMAIL` | no | Host address that gets a copy |

Without the Resend secrets the receipt says no email was sent and offers the `.ics` download instead. No KV namespace is used.

## Honest limits

- No reminders, no two-way Google/Outlook sync (`.ics` and CSV only), no payments, no team round-robin, no recurring meetings or custom questions.
- Booking storage is capped per calendar (`MAX_BOOKINGS`).
- The site's one-click hosted deploy cannot register a Durable Object binding; use Wrangler for this widget.
