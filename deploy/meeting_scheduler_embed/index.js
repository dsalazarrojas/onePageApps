/**
 * Meeting Scheduler Embed — one-page Cloudflare Worker
 *
 * Availability is a weekly rule (days + window + duration + host timezone).
 * Bookings are written to a Durable Object, one instance per calendar, so
 * check-then-book is serialized: the same slot cannot be booked twice.
 *
 * Routes
 *   GET  /                     widget + admin link
 *   GET  /embed                chrome-free widget (iframe target)
 *   GET  /embed.js             auto-resize helper for the iframe
 *   GET  /admin                host page (needs ?key=ADMIN_KEY)
 *   GET  /api/availability     open slots for the next N days
 *   POST /api/book             book a slot -> receipt
 *   GET  /api/receipt          receipt by reference (no email exposed)
 *   POST /api/cancel           cancel by reference (booker) or key (host)
 *   GET  /api/ics              .ics download by reference or slot+key
 *   GET  /api/stats            aggregate counts only (no PII)
 *   GET  /api/health           binding check
 *   GET  /api/admin/bookings   host bookings (?format=csv)
 *   POST /api/admin/config     save availability
 *
 * Bindings (see meeting_scheduler_embed.wrangler.toml)
 *   SCHEDULER            Durable Object namespace
 *   ADMIN_KEY            secret, required for /admin and /api/admin/*
 *   RESEND_API_KEY       optional, enables confirmation emails
 *   FROM_EMAIL           optional, sender address for Resend
 *   FROM_NAME            optional, sender display name
 *   NOTIFICATION_EMAIL   optional, host notification recipient
 */

const CAL_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SLOT_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})Z$/;
const MAX_BOOKINGS = 900;
const SITE_URL = 'https://onepageapps.gic.mx/embeddable-scheduling-widget.html';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() });

    if (path === '/embed.js' && request.method === 'GET') return serveEmbedScript();
    if (path === '/api/health' && request.method === 'GET') return apiHealth(env, url);

    if (path.startsWith('/api/')) return handleApi(request, env, url);

    if (path === '/admin') return serveAdmin(request, env, url);
    if (path === '/') return serveWidget(env, url, 'page');
    if (path === '/embed') return serveWidget(env, url, 'embed');

    return htmlResponse('<h1>Not found</h1><p>Try <a href="/">the scheduler</a>.</p>', 404);
  }
};

// ---------------------------------------------------------------------------
// Durable Object: one instance per calendar. All booking writes go through
// here, so two bookers cannot both pass the "is it free?" check.
// ---------------------------------------------------------------------------
export class Scheduler {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.storage = state.storage;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === '/config') {
        if (request.method === 'GET') return jsonResponse(await this.config());
        if (request.method === 'POST') return jsonResponse(await this.saveConfig(await readJson(request)));
      }
      if (path === '/availability') return jsonResponse(await this.availability());
      if (path === '/book') return jsonResponse(await this.book(await readJson(request)));
      if (path === '/receipt') return jsonResponse(await this.receipt(url.searchParams.get('ref')));
      if (path === '/cancel') return jsonResponse(await this.cancel(await readJson(request)));
      if (path === '/bookings') return jsonResponse(await this.listBookings());
      if (path === '/ics') return jsonResponse(await this.ics(url.searchParams.get('ref'), url.searchParams.get('slot')));
      if (path === '/stats') return jsonResponse(await this.stats());
      if (path === '/emailed') return jsonResponse(await this.markEmailed(await readJson(request)));
      if (path === '/reset') return jsonResponse(await this.reset(await readJson(request)));
      return jsonResponse({ error: 'not found' }, 404);
    } catch (error) {
      return jsonResponse({ error: String(error && error.message ? error.message : error) }, 500);
    }
  }

  async config() {
    const stored = await this.storage.get('config');
    return { config: { ...defaultConfig(''), ...(stored || {}) } };
  }

  async saveConfig(body) {
    const clean = validateConfig(body || {});
    await this.storage.put('config', clean);
    return { ok: true, config: clean };
  }

  async availability() {
    const { config } = await this.config();
    const booked = await this.bookedIds();
    const now = Date.now();
    const earliest = now + config.minNoticeHours * 3600 * 1000;
    const slots = [];
    const startWall = wallDateInTz(new Date(), config.timezone);
    for (let i = 0; i < config.daysAhead; i++) {
      const day = addDays(startWall, i);
      if (!config.days.includes(day.weekday)) continue;
      for (const id of slotIdsForDay(config, day)) {
        const start = slotIdToDate(id);
        if (!start || start.getTime() < earliest) continue;
        slots.push({ id, start: start.toISOString(), taken: booked.has(id) });
      }
    }
    return { ok: true, config: publicConfig(config), slots, serverNow: new Date().toISOString() };
  }

  async book(body) {
    const { config } = await this.config();
    const slotId = String(body.slotId || '');
    const start = slotIdToDate(slotId);
    if (!start) return { error: 'That time is not a valid slot.' };
    if (start.getTime() < Date.now() + config.minNoticeHours * 3600 * 1000) {
      return { error: 'That time is no longer available. Please pick another slot.', status: 410 };
    }
    const day = wallDateInTz(start, config.timezone);
    if (!slotIdsForDay(config, day).includes(slotId)) {
      return { error: 'That time is outside the host availability.', status: 400 };
    }
    const name = String(body.name || '').trim().slice(0, 80);
    const email = String(body.email || '').trim().slice(0, 120);
    const note = String(body.note || '').trim().slice(0, 500);
    if (!name) return { error: 'Please add your name.', field: 'name', status: 400 };
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return { error: 'That email address looks incomplete.', field: 'email', status: 400 };
    }
    const count = Number(await this.storage.get('count')) || 0;
    if (count >= MAX_BOOKINGS) return { error: 'This calendar is full. Contact the host.', status: 503 };

    const key = 'b:' + slotId;
    const existing = await this.storage.get(key);
    if (existing) return { error: 'Someone just took that time. Please pick another slot.', status: 409 };

    const booking = {
      slotId,
      start: start.toISOString(),
      duration: config.duration,
      name,
      email,
      note,
      ref: newRef(),
      bookedAt: new Date().toISOString(),
      tz: String(body.tz || '').slice(0, 60),
      emailedHost: false,
      emailedAttendee: false
    };
    await this.storage.put(key, booking);
    await this.storage.put('r:' + booking.ref, slotId);
    await this.storage.put('count', count + 1);
    await this.storage.put('lastBookedAt', booking.bookedAt);
    return { ok: true, booking: publicBooking(booking, config) };
  }

  async receipt(ref) {
    const booking = await this.findByRef(ref);
    if (!booking) return { error: 'That booking reference was not found.', status: 404 };
    const { config } = await this.config();
    return { ok: true, booking: publicBooking(booking, config) };
  }

  async cancel(body) {
    const ref = String(body.ref || '');
    const slotId = String(body.slotId || '');
    let booking = null;
    if (ref) booking = await this.findByRef(ref);
    else if (slotId) booking = await this.storage.get('b:' + slotId);
    if (!booking) return { error: 'That booking was not found.', status: 404 };
    await this.storage.delete('b:' + booking.slotId);
    await this.storage.delete('r:' + booking.ref);
    const cancelled = Number(await this.storage.get('cancelled')) || 0;
    await this.storage.put('cancelled', cancelled + 1);
    return { ok: true, cancelled: booking.slotId };
  }

  async listBookings() {
    const map = await this.storage.list({ prefix: 'b:', limit: MAX_BOOKINGS });
    const bookings = [...map.values()].sort((a, b) => a.start.localeCompare(b.start));
    return { ok: true, bookings };
  }

  async ics(ref, slotId) {
    let booking = null;
    if (ref) booking = await this.findByRef(ref);
    else if (slotId) booking = await this.storage.get('b:' + slotId);
    if (!booking) return { error: 'That booking was not found.', status: 404 };
    const { config } = await this.config();
    return { ok: true, ics: buildIcs(booking, config) };
  }

  async stats() {
    const count = Number(await this.storage.get('count')) || 0;
    const cancelled = Number(await this.storage.get('cancelled')) || 0;
    const lastBookedAt = (await this.storage.get('lastBookedAt')) || null;
    const since = Date.now() - 7 * 24 * 3600 * 1000;
    const map = await this.storage.list({ prefix: 'b:', limit: MAX_BOOKINGS });
    let last7 = 0;
    for (const booking of map.values()) {
      if (Date.parse(booking.bookedAt) >= since) last7++;
    }
    return { ok: true, bookings: count, cancelled, last7, lastBookedAt, active: map.size };
  }

  async reset(body) {
    await this.storage.delete('count');
    await this.storage.delete('cancelled');
    await this.storage.delete('lastBookedAt');
    if (body && body.clear) {
      const keys = await this.storage.list({ prefix: 'b:', limit: MAX_BOOKINGS });
      for (const key of keys.keys()) await this.storage.delete(key);
      const refs = await this.storage.list({ prefix: 'r:', limit: MAX_BOOKINGS });
      for (const key of refs.keys()) await this.storage.delete(key);
    }
    return { ok: true, reset: true, clearedBookings: Boolean(body && body.clear) };
  }

  async markEmailed(body) {
    const slotId = String(body.slotId || '');
    const booking = await this.storage.get('b:' + slotId);
    if (!booking) return { error: 'not found', status: 404 };
    if (body.host) booking.emailedHost = true;
    if (body.attendee) booking.emailedAttendee = true;
    await this.storage.put('b:' + slotId, booking);
    return { ok: true };
  }

  async bookedIds() {
    const map = await this.storage.list({ prefix: 'b:', limit: MAX_BOOKINGS });
    return new Set([...map.keys()].map((key) => key.slice(2)));
  }

  async findByRef(ref) {
    const clean = String(ref || '').slice(0, 40);
    if (!clean) return null;
    const slotId = await this.storage.get('r:' + clean);
    if (!slotId) return null;
    return (await this.storage.get('b:' + slotId)) || null;
  }
}

// ---------------------------------------------------------------------------
// Outer worker: pages + JSON API
// ---------------------------------------------------------------------------
async function handleApi(request, env, url) {
  const path = url.pathname;
  const cal = cleanCal(url.searchParams.get('cal'));

  if (path === '/api/availability' && request.method === 'GET') {
    const stub = await scheduler(env, cal);
    if (!stub) return noScheduler();
    return proxy(await stub.fetch(new Request('https://do/availability')));
  }

  if (path === '/api/book' && request.method === 'POST') {
    const body = await readJson(request);
    const target = cleanCal(body.cal || cal);
    const stub = await scheduler(env, target);
    if (!stub) return noScheduler();
    const result = await doJson(await stub.fetch(doRequest('/book', body)));
    if (!result.ok) return jsonResponse({ error: result.error, field: result.field || null }, result.status || 400);
    const { config } = await doJson(await stub.fetch(new Request('https://do/config')));
    const emails = await sendBookingEmails(env, config, result.booking, body.email);
    if (emails.host || emails.attendee) {
      await stub.fetch(doRequest('/emailed', { slotId: result.booking.slotId, host: emails.host, attendee: emails.attendee }))
        .then((r) => r.text()).catch(() => '');
    }
    return jsonResponse({
      ok: true,
      booking: { ...result.booking, emailedHost: emails.host, emailedAttendee: emails.attendee }
    });
  }

  if (path === '/api/receipt' && request.method === 'GET') {
    const stub = await scheduler(env, cal);
    if (!stub) return noScheduler();
    return proxy(await stub.fetch(new Request('https://do/receipt?ref=' + encodeURIComponent(url.searchParams.get('ref') || ''))));
  }

  if (path === '/api/cancel' && request.method === 'POST') {
    const body = await readJson(request);
    const target = cleanCal(body.cal || cal);
    const stub = await scheduler(env, target);
    if (!stub) return noScheduler();
    const adminKey = String(body.adminKey || url.searchParams.get('key') || '');
    const isAdmin = adminAllowed(env, adminKey);
    if (!isAdmin && !body.ref) return jsonResponse({ error: 'A booking reference is required to cancel.' }, 400);
    return proxy(await stub.fetch(doRequest('/cancel', isAdmin ? body : { ref: body.ref })));
  }

  if (path === '/api/ics' && request.method === 'GET') {
    const stub = await scheduler(env, cal);
    if (!stub) return noScheduler();
    const ref = url.searchParams.get('ref') || '';
    const slot = url.searchParams.get('slot') || '';
    const isAdmin = adminAllowed(env, url.searchParams.get('key') || '');
    if (!ref && !(slot && isAdmin)) return jsonResponse({ error: 'A booking reference is required.' }, 400);
    const result = await doJson(await stub.fetch(new Request('https://do/ics?ref=' + encodeURIComponent(ref) + '&slot=' + encodeURIComponent(isAdmin ? slot : ''))));
    if (!result.ok) return jsonResponse({ error: result.error }, result.status || 404);
    return new Response(result.ics, {
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': 'attachment; filename="meeting.ics"',
        'Cache-Control': 'no-store',
        ...cors()
      }
    });
  }

  if (path === '/api/stats' && request.method === 'GET') {
    const stub = await scheduler(env, cal);
    if (!stub) return noScheduler();
    return proxy(await stub.fetch(new Request('https://do/stats')));
  }

  if (path === '/api/admin/bookings' && request.method === 'GET') {
    if (!adminAllowed(env, url.searchParams.get('key') || '')) return jsonResponse({ error: 'Admin key required.' }, 401);
    const stub = await scheduler(env, cal);
    if (!stub) return noScheduler();
    const result = await doJson(await stub.fetch(new Request('https://do/bookings')));
    const { config } = await doJson(await stub.fetch(new Request('https://do/config')));
    if (url.searchParams.get('format') === 'csv') {
      return new Response(toCsv(result.bookings, config), {
        headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="bookings.csv"', 'Cache-Control': 'no-store' }
      });
    }
    return jsonResponse({ ok: true, config: publicConfig(config), bookings: result.bookings.map((b) => adminBooking(b, config)) });
  }

  if (path === '/api/admin/reset' && request.method === 'POST') {
    if (!adminAllowed(env, url.searchParams.get('key') || '')) return jsonResponse({ error: 'Admin key required.' }, 401);
    const body = await readJson(request);
    const target = cleanCal(body.cal || cal);
    const stub = await scheduler(env, target);
    if (!stub) return noScheduler();
    return proxy(await stub.fetch(doRequest('/reset', body)));
  }

  if (path === '/api/admin/config' && request.method === 'POST') {
    if (!adminAllowed(env, url.searchParams.get('key') || '')) return jsonResponse({ error: 'Admin key required.' }, 401);
    const body = await readJson(request);
    const target = cleanCal(body.cal || cal);
    const stub = await scheduler(env, target);
    if (!stub) return noScheduler();
    return proxy(await stub.fetch(doRequest('/config', body)));
  }

  return jsonResponse({ error: 'not found' }, 404);
}

function doRequest(path, body) {
  return new Request('https://do' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
}

async function scheduler(env, cal) {
  if (!env || !env.SCHEDULER || typeof env.SCHEDULER.idFromName !== 'function') return null;
  const id = env.SCHEDULER.idFromName('cal:' + cal);
  return env.SCHEDULER.get(id);
}

async function doJson(response) {
  const text = await response.text();
  try { return JSON.parse(text); } catch { return { error: 'Bad response from calendar store.' }; }
}

function proxy(response) {
  return new Response(response.body, { status: response.status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors() } });
}

function apiHealth(env, url) {
  const hasDo = Boolean(env && env.SCHEDULER);
  const hasAdmin = Boolean(env && typeof env.ADMIN_KEY === 'string' && env.ADMIN_KEY.trim());
  return jsonResponse({ ok: hasDo, durableObject: hasDo, adminKey: hasAdmin, cal: cleanCal(url.searchParams.get('cal')) });
}

function noScheduler() {
  return jsonResponse({
    error: 'This worker is missing its SCHEDULER Durable Object binding. Deploy with the provided wrangler.toml, or bind a Durable Object namespace named SCHEDULER in the dashboard.'
  }, 503);
}

function adminAllowed(env, key) {
  const expected = env && typeof env.ADMIN_KEY === 'string' ? env.ADMIN_KEY.trim() : '';
  const given = String(key || '').trim();
  if (!expected || !given || expected.length !== given.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Availability math (host timezone -> UTC instants)
// ---------------------------------------------------------------------------
function defaultConfig(cal) {
  return {
    cal,
    title: '30-minute meeting',
    hostName: '',
    note: '',
    duration: 30,
    timezone: 'America/Mexico_City',
    days: [1, 2, 3, 4, 5],
    start: '09:00',
    end: '17:00',
    lunchStart: '',
    lunchEnd: '',
    daysAhead: 21,
    minNoticeHours: 2
  };
}

function validateConfig(input) {
  const base = defaultConfig(cleanCal(input.cal));
  const timezone = validTimezone(input.timezone) ? String(input.timezone) : base.timezone;
  const duration = clampInt(input.duration, 5, 240, base.duration);
  const start = validHm(input.start) ? String(input.start) : base.start;
  const end = validHm(input.end) ? String(input.end) : base.end;
  const days = Array.isArray(input.days)
    ? [...new Set(input.days.map((d) => parseInt(d, 10)).filter((d) => d >= 0 && d <= 6))].sort()
    : base.days;
  return {
    cal: base.cal,
    title: String(input.title || base.title).slice(0, 80),
    hostName: String(input.hostName || '').slice(0, 60),
    note: String(input.note || '').slice(0, 240),
    duration,
    timezone,
    days: days.length ? days : base.days,
    start: hmMinutes(start) < hmMinutes(end) ? start : base.start,
    end: hmMinutes(start) < hmMinutes(end) ? end : base.end,
    lunchStart: validHm(input.lunchStart) ? String(input.lunchStart) : '',
    lunchEnd: validHm(input.lunchEnd) ? String(input.lunchEnd) : '',
    daysAhead: clampInt(input.daysAhead, 1, 60, base.daysAhead),
    minNoticeHours: clampInt(input.minNoticeHours, 0, 168, base.minNoticeHours)
  };
}

function publicConfig(config) {
  return {
    cal: config.cal,
    title: config.title,
    hostName: config.hostName,
    note: config.note,
    duration: config.duration,
    timezone: config.timezone,
    days: config.days,
    start: config.start,
    end: config.end,
    daysAhead: config.daysAhead,
    minNoticeHours: config.minNoticeHours
  };
}

function publicBooking(booking, config) {
  return {
    ref: booking.ref,
    slotId: booking.slotId,
    start: booking.start,
    duration: booking.duration,
    name: booking.name,
    note: booking.note || '',
    title: config.title,
    hostName: config.hostName,
    timezone: config.timezone,
    bookedAt: booking.bookedAt,
    emailedHost: Boolean(booking.emailedHost),
    emailedAttendee: Boolean(booking.emailedAttendee)
  };
}

function adminBooking(booking, config) {
  return {
    ...publicBooking(booking, config),
    email: booking.email || '',
    tz: booking.tz || '',
    localWhen: formatInTz(booking.start, config.timezone, true)
  };
}

function slotIdsForDay(config, day) {
  const ids = [];
  // Same rule for rendering availability and for accepting a booking: a slot
  // that was never offered must never be bookable.
  if (!config.days.includes(day.weekday)) return ids;
  const step = config.duration;
  const dayStart = hmMinutes(config.start);
  const dayEnd = hmMinutes(config.end);
  const lunchFrom = config.lunchStart && config.lunchEnd ? hmMinutes(config.lunchStart) : null;
  const lunchTo = config.lunchStart && config.lunchEnd ? hmMinutes(config.lunchEnd) : null;
  for (let minutes = dayStart; minutes + step <= dayEnd; minutes += step) {
    if (lunchFrom !== null && minutes < lunchTo && minutes + step > lunchFrom) continue;
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    const utc = wallToUtc(day.year, day.month, day.day, hours, mins, config.timezone);
    if (utc === null) continue;
    ids.push(toSlotId(utc));
  }
  return ids;
}

function toSlotId(utcMs) {
  const d = new Date(utcMs);
  const pad = (n) => String(n).padStart(2, '0');
  return String(d.getUTCFullYear()) + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate()) + 'T' + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + 'Z';
}

function slotIdToDate(id) {
  const m = SLOT_RE.exec(String(id || ''));
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]));
}

function wallToUtc(year, month, day, hour, minute, timezone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  let offset = tzOffset(guess, timezone);
  let ts = guess - offset;
  const second = tzOffset(ts, timezone);
  if (second !== offset) ts = guess - second;
  return Number.isFinite(ts) ? ts : null;
}

function tzOffset(utcMs, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(new Date(utcMs));
  const map = {};
  for (const part of parts) if (part.type !== 'literal') map[part.type] = part.value;
  const asUtc = Date.UTC(+map.year, +map.month - 1, +map.day, Number(map.hour) % 24, +map.minute, +map.second);
  return asUtc - utcMs;
}

function wallDateInTz(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short'
  }).formatToParts(date);
  const map = {};
  for (const part of parts) if (part.type !== 'literal') map[part.type] = part.value;
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(map.weekday);
  return { year: +map.year, month: +map.month, day: +map.day, weekday };
}

function addDays(day, offset) {
  const d = new Date(Date.UTC(day.year, day.month - 1, day.day + offset));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: d.getUTCDay() };
}

function formatInTz(iso, timezone, long) {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      weekday: long ? 'short' : undefined,
      month: long ? 'short' : undefined,
      day: long ? 'numeric' : undefined,
      hour: 'numeric', minute: '2-digit', timeZoneName: 'short'
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function buildIcs(booking, config) {
  const start = new Date(booking.start);
  const end = new Date(start.getTime() + booking.duration * 60000);
  const stamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const title = booking.title || config.title;
  const description = 'Booked with ' + (config.hostName || 'the host') + '. Reference ' + booking.ref + '.';
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//OnePageApps//Meeting Scheduler//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    'UID:' + booking.ref + '@onepageapps.gic.mx',
    'DTSTAMP:' + stamp(new Date()),
    'DTSTART:' + stamp(start),
    'DTEND:' + stamp(end),
    'SUMMARY:' + icsText(title),
    'DESCRIPTION:' + icsText(description),
    'END:VEVENT',
    'END:VCALENDAR'
  ];
  return lines.join('\r\n') + '\r\n';
}

function icsText(value) {
  return String(value || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
}

function toCsv(bookings, config) {
  const rows = [['when_host_tz', 'start_utc', 'duration_min', 'name', 'email', 'note', 'reference', 'booked_at']];
  for (const booking of bookings) {
    rows.push([
      formatInTz(booking.start, config.timezone, true),
      booking.start,
      String(booking.duration),
      booking.name,
      booking.email || '',
      (booking.note || '').replace(/\s+/g, ' '),
      booking.ref,
      booking.bookedAt
    ]);
  }
  return rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function csvCell(value) {
  const text = String(value == null ? '' : value);
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

// ---------------------------------------------------------------------------
// Email (optional). Nothing is claimed unless the provider accepted it.
// ---------------------------------------------------------------------------
async function sendBookingEmails(env, config, booking, attendeeEmail) {
  const result = { host: false, attendee: false };
  const apiKey = str(env && env.RESEND_API_KEY);
  const from = str(env && env.FROM_EMAIL);
  if (!apiKey || !from) return result;
  const fromName = str(env && env.FROM_NAME) || 'Meeting Scheduler';
  const when = formatInTz(booking.start, config.timezone, true) + ' (' + config.timezone + ')';
  const hostTo = str(env && env.NOTIFICATION_EMAIL);
  if (hostTo) {
    result.host = await resend(apiKey, {
      from: fromName + ' <' + from + '>',
      to: [hostTo],
      subject: 'New booking: ' + booking.name + ' — ' + when,
      html: '<p><strong>' + escHtml(booking.name) + '</strong> booked <strong>' + escHtml(config.title) + '</strong>.</p>'
        + '<p>When: ' + escHtml(when) + '<br>Email: ' + escHtml(booking.email || '—')
        + '<br>Note: ' + escHtml(booking.note || '—') + '<br>Reference: ' + escHtml(booking.ref) + '</p>'
    });
  }
  const to = String(attendeeEmail || '').trim();
  if (to) {
    result.attendee = await resend(apiKey, {
      from: fromName + ' <' + from + '>',
      to: [to],
      subject: 'Confirmed: ' + config.title + ' — ' + when,
      html: '<p>You are booked with ' + escHtml(config.hostName || 'the host') + '.</p>'
        + '<p>When: ' + escHtml(when) + '<br>Duration: ' + booking.duration + ' minutes'
        + '<br>Reference: ' + escHtml(booking.ref) + '</p>'
    });
  }
  return result;
}

async function resend(apiKey, payload) {
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return response.ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function readJson(request) {
  return request.json().catch(() => ({}));
}

function str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function cleanCal(value) {
  const cal = String(value || '').trim().toLowerCase();
  return CAL_RE.test(cal) ? cal : 'default';
}

function clampInt(value, min, max, fallback) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function validHm(value) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value || ''));
}

function hmMinutes(value) {
  const [h, m] = String(value).split(':');
  return (+h) * 60 + (+m);
}

function validTimezone(value) {
  if (!value) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: String(value) }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function newRef() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function escHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function cors() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors() }
  });
}

function htmlResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

// ---------------------------------------------------------------------------
// Widget page (also the iframe target: mode=embed)
// ---------------------------------------------------------------------------
const PAGE = String.raw`<!DOCTYPE html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<link rel="icon" href="data:,">
<title>Book a meeting</title>
<style>
*,*::before,*::after{box-sizing:border-box}
[hidden]{display:none!important}
:root{
  --accent:#e2550f;--accent-ink:#fff;--accent-soft:#fbeade;
  --bg:#fbf8f5;--card:#fff;--ink:#191512;--muted:#6f655c;--line:#e9e2da;
  --ok:#0b7a52;--shadow:0 1px 2px rgba(25,21,18,.05),0 18px 44px -30px rgba(25,21,18,.45);
  --r:20px;--r-sm:12px
}
[data-theme=dark]{
  --accent:#ff7a3d;--accent-soft:#3a1c0c;
  --bg:#0c0b0a;--card:#161412;--ink:#f7f3ee;--muted:#a79c91;--line:#2b2622;
  --ok:#4ade80;--shadow:0 1px 2px rgba(0,0,0,.6),0 26px 60px -34px rgba(0,0,0,.95)
}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;font-size:16px;line-height:1.5;-webkit-font-smoothing:antialiased}
.shell{max-width:960px;margin:0 auto;padding:26px 20px 34px}
body[data-mode=embed] .shell{padding:18px 16px 22px;max-width:100%}
.bar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:26px}
.who{display:flex;align-items:center;gap:10px;font-weight:650;font-size:14px;letter-spacing:-.01em}
.avatar{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:50%;background:var(--accent);color:var(--accent-ink);font-size:13px;font-weight:800;letter-spacing:.02em}
.tz{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--muted)}
.tz select{font:inherit;font-size:12.5px;color:var(--ink);background:var(--card);border:1px solid var(--line);border-radius:999px;padding:7px 10px;max-width:min(60vw,230px);min-height:34px}
.hero{margin-bottom:24px}
.eyebrow{margin:0 0 10px;font-size:11px;font-weight:750;letter-spacing:.15em;text-transform:uppercase;color:var(--accent)}
h1{margin:0;font-size:clamp(26px,4.4vw,38px);line-height:1.1;letter-spacing:-.025em;font-weight:800}
.lede{margin:10px 0 0;color:var(--muted);font-size:15.5px;max-width:52ch;line-height:1.55}
.facts{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px}
.fact{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;color:var(--ink);background:var(--card);border:1px solid var(--line);border-radius:999px;padding:6px 12px}
.fact b{color:var(--accent)}
.board{display:grid;grid-template-columns:minmax(0,.92fr) minmax(0,1.08fr);gap:16px;align-items:stretch}
@media(max-width:720px){.board{grid-template-columns:1fr}}
.card{display:flex;flex-direction:column;background:var(--card);border:1px solid var(--line);border-radius:var(--r);padding:18px;box-shadow:var(--shadow)}
.calhead{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}
.month{margin:0;font-size:15px;font-weight:750;letter-spacing:-.01em}
.ghost{appearance:none;display:inline-flex;align-items:center;justify-content:center;width:38px;height:38px;border-radius:50%;border:1px solid var(--line);background:var(--card);color:var(--ink);font-size:18px;line-height:1;cursor:pointer;transition:border-color .15s,color .15s}
.ghost:hover:not(:disabled){border-color:var(--accent);color:var(--accent)}
.ghost:disabled{opacity:.3;cursor:not-allowed}
.dow{display:grid;grid-template-columns:repeat(7,1fr);gap:2px;margin-bottom:4px}
.dow span{text-align:center;font-size:10.5px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);padding:4px 0}
.days{display:grid;grid-template-columns:repeat(7,1fr);gap:3px}
.day{position:relative;appearance:none;border:0;background:transparent;color:var(--ink);font:inherit;font-size:14px;font-variant-numeric:tabular-nums;border-radius:11px;min-height:42px;display:flex;align-items:center;justify-content:center;cursor:default}
.day.pad{visibility:hidden}
.day.off{color:var(--muted);opacity:.32}
.day.open{cursor:pointer;font-weight:700}
.day.open:hover{background:var(--accent-soft)}
.day.open::after{content:"";position:absolute;bottom:6px;width:4px;height:4px;border-radius:50%;background:var(--accent)}
.day[aria-selected=true]{background:var(--accent);color:var(--accent-ink);box-shadow:0 8px 18px -10px rgba(226,85,15,.9)}
.day[aria-selected=true]::after{background:var(--accent-ink)}
.day:focus-visible,.slot:focus-visible,.ghost:focus-visible,.primary:focus-visible,.back:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.hint{margin:12px 0 0;font-size:12px;color:var(--muted);line-height:1.45}
.timeshead{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin-bottom:14px}
#viewTimes,#viewForm{display:flex;flex-direction:column;flex:1}
h2{margin:0;font-size:16.5px;font-weight:750;letter-spacing:-.015em}
.count{font-size:12px;font-weight:650;color:var(--muted)}
.slots{display:grid;grid-template-columns:repeat(auto-fill,minmax(104px,1fr));gap:8px}
@media(max-width:400px){.slots{grid-template-columns:repeat(2,1fr)}}
.slot{appearance:none;border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:var(--r-sm);min-height:48px;padding:10px 6px;font:inherit;font-size:14px;font-weight:650;font-variant-numeric:tabular-nums;cursor:pointer;transition:border-color .15s,color .15s,background .15s}
.slot:hover:not(:disabled){border-color:var(--accent);color:var(--accent);background:var(--accent-soft)}
.slot:disabled{opacity:.5;cursor:not-allowed}
.slot .tag{display:block;font-size:9.5px;font-weight:800;letter-spacing:.09em;text-transform:uppercase;color:var(--muted);margin-top:1px}
.slot[aria-pressed=true]{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}
.empty{margin:18px 0 4px;font-size:14px;color:var(--muted);line-height:1.5}
.back{appearance:none;border:0;background:transparent;color:var(--muted);font:inherit;font-size:12.5px;font-weight:650;padding:0;cursor:pointer;margin-bottom:12px}
.back:hover{color:var(--accent)}
.chosen{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:1px 12px;background:var(--accent-soft);border:1px solid color-mix(in srgb,var(--accent) 30%,transparent);border-radius:var(--r-sm);padding:12px 14px;margin-bottom:16px}
.chosen-when{grid-column:1;font-weight:750;font-size:14.5px;letter-spacing:-.01em}
.chosen-tz{grid-column:1;font-size:11.5px;color:var(--muted)}
.link{grid-column:2;grid-row:1 / span 2;appearance:none;border:0;background:transparent;color:var(--accent);font:inherit;font-size:12.5px;font-weight:750;cursor:pointer;padding:6px 2px;align-self:center}
.field{display:block;margin-bottom:13px}
.field>span{display:block;font-size:12.5px;font-weight:700;margin-bottom:6px;letter-spacing:-.005em}
.field em{color:var(--muted);font-weight:500;font-style:normal}
input,textarea,select{font:inherit;font-size:14.5px;color:var(--ink);background:var(--bg);border:1px solid var(--line);border-radius:var(--r-sm);padding:12px 13px;width:100%;min-height:48px}
textarea{resize:vertical;line-height:1.45}
input:focus,textarea:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.primary{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:8px;width:100%;background:var(--accent);color:var(--accent-ink);border:0;border-radius:14px;padding:14px 18px;font:inherit;font-size:15px;font-weight:750;letter-spacing:-.01em;cursor:pointer;min-height:52px;text-decoration:none;transition:filter .15s}
.primary:hover{filter:brightness(1.06)}
.primary:disabled{opacity:.65;cursor:progress}
.err{margin:0 0 12px;font-size:13px;font-weight:600;color:#c2410c;background:#fff1e8;border:1px solid #f6c8a8;border-radius:10px;padding:9px 11px}
[data-theme=dark] .err{background:#2a1408;border-color:#5a2a10;color:#ffb08a}
.fine{margin:12px 0 0;font-size:11.5px;color:var(--muted);line-height:1.5}
.receipt{max-width:520px;margin:6px auto 0;text-align:center}
.tick{width:60px;height:60px;border-radius:50%;background:var(--accent-soft);color:var(--accent);display:flex;align-items:center;justify-content:center;font-size:28px;font-weight:800;margin:0 auto 16px}
.receipt h2{font-size:clamp(22px,3.6vw,30px);letter-spacing:-.025em;font-weight:800}
.receipt .lede{margin-left:auto;margin-right:auto}
.receipt-card{margin:22px 0 18px;text-align:left;background:var(--card);border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--shadow);padding:6px 18px}
.row{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:13px 0;border-bottom:1px dashed var(--line)}
.row:last-child{border-bottom:0}
.row>span{font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);padding-top:2px}
.row>div{text-align:right}
.row b{display:block;font-size:14.5px;font-weight:700;letter-spacing:-.01em}
.row small{display:block;font-size:11.5px;color:var(--muted);margin-top:2px}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.08em;font-size:13.5px}
.rcActions{display:flex;flex-direction:column;gap:9px;margin-bottom:16px}
.rcActions .ghost{width:100%;height:auto;border-radius:14px;padding:13px;font-size:14px;font-weight:650;color:var(--muted)}
.next{font-size:13.5px;line-height:1.55;color:var(--ink);margin:0 auto 6px;max-width:44ch}
.brandline{margin:26px 0 0;text-align:center;font-size:11.5px;color:var(--muted)}
.brandline a{color:inherit;text-decoration:none;border-bottom:1px solid var(--line)}
.brandline a:hover{color:var(--accent);border-color:var(--accent)}
.loadstate{display:flex;flex-direction:column;gap:10px;align-items:flex-start}
.skel{width:100%;height:14px;border-radius:7px;background:linear-gradient(90deg,var(--line),transparent,var(--line));background-size:200% 100%;animation:sh 1.4s linear infinite}
@keyframes sh{0%{background-position:200% 0}100%{background-position:-200% 0}}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
</style>
<script>
(function(){
  var q=new URLSearchParams(location.search).get('theme');
  var dark=q==='dark'||(q!=='light'&&window.matchMedia&&window.matchMedia('(prefers-color-scheme:dark)').matches);
  document.documentElement.setAttribute('data-theme',dark?'dark':'light');
})();
</script>
</head>
<body data-mode="__MODE__">
<div class="shell">
  <div class="bar">
    <div class="who"><span class="avatar" id="avatar">·</span><span id="hostLabel">Scheduling</span></div>
    <label class="tz"><span>Times in</span><select id="tzSelect" aria-label="Timezone"></select></label>
  </div>

  <header class="hero">
    <p class="eyebrow" id="eyebrow">Book a meeting</p>
    <h1 id="title">Loading times…</h1>
    <p class="lede" id="lede">Fetching this calendar's availability.</p>
    <div class="facts" id="facts"></div>
  </header>

  <div class="board" id="board">
    <section class="card" aria-label="Choose a date">
      <div class="calhead">
        <button type="button" class="ghost" id="prev" aria-label="Previous month">&#8249;</button>
        <p class="month" id="month">&nbsp;</p>
        <button type="button" class="ghost" id="next" aria-label="Next month">&#8250;</button>
      </div>
      <div class="dow" aria-hidden="true"><span>Sun</span><span>Mon</span><span>Tue</span><span>Wed</span><span>Thu</span><span>Fri</span><span>Sat</span></div>
      <div class="days" id="days"></div>
      <p class="hint" id="hint">Days with a dot have open times.</p>
    </section>

    <section class="card" aria-label="Choose a time">
      <div id="viewTimes">
        <div class="timeshead"><h2 id="dayLabel">Pick a date</h2><span class="count" id="count"></span></div>
        <div class="slots" id="slots"></div>
        <p class="empty" id="empty" hidden></p>
      </div>
      <div id="viewForm" hidden>
        <button type="button" class="back" id="back">&#8249; All times</button>
        <div class="chosen">
          <span class="chosen-when" id="chosenWhen"></span>
          <span class="chosen-tz" id="chosenTz"></span>
          <button type="button" class="link" id="change">Change</button>
        </div>
        <form id="form" novalidate>
          <label class="field"><span>Your name</span><input id="fName" name="name" autocomplete="name" maxlength="80" placeholder="Ada Lovelace"></label>
          <label class="field"><span>Email <em>— optional</em></span><input id="fEmail" name="email" type="email" autocomplete="email" maxlength="120" placeholder="you@example.com"></label>
          <label class="field"><span>Anything to prepare? <em>— optional</em></span><textarea id="fNote" name="note" rows="3" maxlength="500" placeholder="Agenda, links, context"></textarea></label>
          <p class="err" id="formErr" hidden></p>
          <button type="submit" class="primary" id="submit">Confirm booking</button>
          <p class="fine">No account needed. You get a reference to cancel with.</p>
        </form>
      </div>
    </section>
  </div>

  <section class="receipt" id="receipt" hidden aria-live="polite">
    <div class="tick" id="rcTick">&#10003;</div>
    <p class="eyebrow">Confirmed</p>
    <h2 id="rcTitle">You are booked</h2>
    <p class="lede" id="rcWho"></p>
    <div class="receipt-card">
      <div class="row"><span>When</span><div><b id="rcWhen"></b><small id="rcWhenTz"></small></div></div>
      <div class="row"><span>Length</span><div><b id="rcDur"></b></div></div>
      <div class="row"><span>With</span><div><b id="rcHost"></b></div></div>
      <div class="row"><span>Meeting</span><div><b id="rcMeeting"></b></div></div>
      <div class="row"><span>Reference</span><div><b class="mono" id="rcRef"></b></div></div>
    </div>
    <div class="rcActions">
      <a class="primary" id="rcIcs" href="#">Add to calendar (.ics)</a>
      <button type="button" class="ghost" id="rcCancel">Cancel this booking</button>
    </div>
    <p class="next" id="rcNext"></p>
    <p class="fine" id="rcFine"></p>
  </section>

  <p class="brandline"><a href="__SITE__" target="_blank" rel="noopener">Embeddable scheduling widget</a> by One-Page Apps</p>
</div>

<script>
(function(){
  var CAL='__CAL__';
  var SITE='__SITE__';
  var $=function(id){return document.getElementById(id);};
  var state={data:null,tz:'',byDay:{},days:[],month:null,selDay:null,selSlot:null,booking:null,sample:false};
  var esc=function(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c];});};
  var pad=function(n){return String(n).padStart(2,'0');};
  var TZS=[];

  function browserTz(){
    try{return Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC';}catch(e){return 'UTC';}
  }
  function tzList(){
    var list=[];
    try{if(Intl.supportedValuesOf){list=Intl.supportedValuesOf('timeZone');}}catch(e){}
    if(!list.length){list=['America/Mexico_City','America/New_York','America/Chicago','America/Denver','America/Los_Angeles','America/Sao_Paulo','Europe/London','Europe/Madrid','Europe/Berlin','Europe/Paris','Africa/Cairo','Asia/Dubai','Asia/Kolkata','Asia/Singapore','Asia/Tokyo','Australia/Sydney','Pacific/Auckland','UTC'];}
    return list;
  }
  function tzName(date,tz){
    try{
      var parts=new Intl.DateTimeFormat('en-US',{timeZone:tz,timeZoneName:'short'}).formatToParts(date);
      for(var i=0;i<parts.length;i++){if(parts[i].type==='timeZoneName'){return parts[i].value;}}
    }catch(e){}
    return '';
  }
  function fmtTime(iso,tz){
    try{return new Intl.DateTimeFormat('en-US',{timeZone:tz,hour:'numeric',minute:'2-digit'}).format(new Date(iso));}
    catch(e){return iso.slice(11,16);}
  }
  function fmtFull(iso,tz){
    try{return new Intl.DateTimeFormat('en-US',{timeZone:tz,weekday:'long',month:'long',day:'numeric',hour:'numeric',minute:'2-digit'}).format(new Date(iso));}
    catch(e){return iso;}
  }
  function dayKey(iso,tz){
    var d=new Date(iso);
    try{
      var parts=new Intl.DateTimeFormat('en-CA',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(d);
      var o={};parts.forEach(function(p){o[p.type]=p.value;});
      return o.year+'-'+o.month+'-'+o.day;
    }catch(e){return iso.slice(0,10);}
  }
  function keyToLabel(key){
    var p=key.split('-');
    var d=new Date(Date.UTC(+p[0],+p[1]-1,+p[2],12));
    try{return new Intl.DateTimeFormat('en-US',{timeZone:'UTC',weekday:'long',month:'short',day:'numeric'}).format(d);}
    catch(e){return key;}
  }
  function keyToMonth(key){var p=key.split('-');return {y:+p[0],m:+p[1]-1};}

  function buildTzSelect(){
    var sel=$('tzSelect');
    TZS=tzList();
    var html='';
    for(var i=0;i<TZS.length;i++){
      html+='<option value="'+esc(TZS[i])+'">'+esc(TZS[i].replace(/_/g,' '))+'</option>';
    }
    sel.innerHTML=html;
  }

  function groupSlots(){
    var map={},order=[];
    var slots=(state.data&&state.data.slots)||[];
    for(var i=0;i<slots.length;i++){
      var s=slots[i];
      var k=dayKey(s.start,state.tz);
      if(!map[k]){map[k]=[];order.push(k);}
      map[k].push(s);
    }
    order.sort();
    state.byDay=map;
    state.days=order;
  }

  function renderHeader(){
    var cfg=state.data.config||{};
    var dur=cfg.duration||30;
    $('title').textContent=cfg.title||'Meeting';
    $('hostLabel').textContent=cfg.hostName?('with '+cfg.hostName):'Scheduling';
    $('avatar').textContent=(cfg.hostName||'·').trim().charAt(0).toUpperCase()||'·';
    var lede=cfg.note||(dur+' minutes, one on one. Pick any open time — it is booked the moment you confirm.');
    $('lede').textContent=lede;
    var next=state.days[0]?keyToLabel(state.days[0]):'';
    $('facts').innerHTML=''
      +'<span class="fact"><b>'+dur+'</b> min</span>'
      +'<span class="fact">'+(next?'Next open: <b>'+esc(next.split(',')[0])+'</b>':'No open times yet')+'</span>'
      +'<span class="fact">Host timezone: <b>'+esc(cfg.timezone||'UTC')+'</b></span>';
    var tzLabel=tzName(new Date(),state.tz);
    $('hint').textContent='Days with a dot have open times. Showing '+state.tz+(tzLabel?' ('+tzLabel+')':'')+'.';
  }

  function renderCalendar(){
    if(!state.month){state.month={y:new Date().getFullYear(),m:new Date().getMonth()};}
    var y=state.month.y,m=state.month.m;
    var monthDate=new Date(Date.UTC(y,m,1,12));
    var label;
    try{label=new Intl.DateTimeFormat('en-US',{timeZone:'UTC',month:'long',year:'numeric'}).format(monthDate);}
    catch(e){label=y+'-'+pad(m+1);}
    $('month').textContent=label;
    var lead=new Date(Date.UTC(y,m,1)).getUTCDay();
    var total=new Date(Date.UTC(y,m+1,0)).getUTCDate();
    var html='';
    for(var i=0;i<lead;i++){html+='<span class="day pad"></span>';}
    for(var d=1;d<=total;d++){
      var key=y+'-'+pad(m+1)+'-'+pad(d);
      var open=!!state.byDay[key];
      var sel=state.selDay===key;
      html+='<button type="button" class="day '+(open?'open':'off')+'" data-day="'+key+'"'
        +(open?'':' disabled aria-disabled="true"')
        +' aria-selected="'+(sel?'true':'false')+'"'
        +' aria-label="'+esc(keyToLabel(key))+(open?' — has open times':' — no open times')+'">'+d+'</button>';
    }
    $('days').innerHTML=html;
    var bounds=monthBounds();
    $('prev').disabled=!bounds||bounds.min>=y*12+m;
    $('next').disabled=!bounds||bounds.max<=y*12+m;
  }

  function monthBounds(){
    if(!state.days.length)return null;
    var a=keyToMonth(state.days[0]),b=keyToMonth(state.days[state.days.length-1]);
    return {min:a.y*12+a.m,max:b.y*12+b.m};
  }

  function renderSlots(){
    var list=state.byDay[state.selDay]||[];
    $('dayLabel').textContent=state.selDay?keyToLabel(state.selDay):'Pick a date';
    var open=list.filter(function(s){return !s.taken;}).length;
    $('count').textContent=list.length?(open+' of '+list.length+' open'):'';
    var html='';
    for(var i=0;i<list.length;i++){
      var s=list[i];
      html+='<button type="button" class="slot" data-slot="'+esc(s.id)+'"'
        +(s.taken?' disabled aria-disabled="true"':'')+'>'
        +esc(fmtTime(s.start,state.tz))
        +(s.taken?'<span class="tag">Booked</span>':'')+'</button>';
    }
    $('slots').innerHTML=html;
    var empty=$('empty');
    if(!list.length){
      empty.hidden=false;
      empty.textContent=state.sample?'Sample times only — booking needs the deployed worker.':'No open times in the next '+((state.data.config&&state.data.config.daysAhead)||21)+' days.';
    }else{empty.hidden=true;empty.textContent='';}
  }

  function render(){
    groupSlots();
    renderHeader();
    if(!state.selDay||!state.byDay[state.selDay]){
      state.selDay=state.days[0]||null;
    }
    if(state.selDay){state.month=keyToMonth(state.selDay);}
    renderCalendar();
    renderSlots();
    reportHeight();
  }

  function openForm(slot){
    state.selSlot=slot;
    $('viewTimes').hidden=true;
    $('viewForm').hidden=false;
    $('chosenWhen').textContent=fmtFull(slot.start,state.tz);
    $('chosenTz').textContent=state.tz+(tzName(new Date(slot.start),state.tz)?' ('+tzName(new Date(slot.start),state.tz)+')':'');
    $('formErr').hidden=true;
    $('submit').disabled=false;
    $('submit').textContent='Confirm booking';
    setTimeout(function(){try{$('fName').focus();}catch(e){}},60);
    try{$('viewForm').scrollIntoView({block:'nearest'});}catch(e){}
    reportHeight();
  }

  function closeForm(){
    state.selSlot=null;
    $('viewForm').hidden=true;
    $('viewTimes').hidden=false;
    renderSlots();
    reportHeight();
  }

  function showError(message){
    var el=$('formErr');
    el.textContent=message;
    el.hidden=false;
  }

  function renderReceipt(b){
    var hostTz=b.timezone||'UTC';
    $('board').hidden=true;
    $('receipt').hidden=false;
    try{$('receipt').scrollIntoView({block:'start'});}catch(e){}
    $('rcTick').textContent='\u2713';
    $('rcTitle').textContent='You are booked';
    $('rcWho').textContent=(b.hostName?'You are meeting '+b.hostName+'.':'Your time is reserved.')+' Save the reference below.';
    $('rcWhen').textContent=fmtFull(b.start,state.tz);
    var tzLbl=state.tz+(tzName(new Date(b.start),state.tz)?' ('+tzName(new Date(b.start),state.tz)+')':'');
    $('rcWhenTz').textContent=tzLbl+(state.tz!==hostTz?' · host time '+fmtFull(b.start,hostTz):'');
    $('rcDur').textContent=b.duration+' minutes';
    $('rcHost').textContent=b.hostName||'the host';
    $('rcMeeting').textContent=b.title||'Meeting';
    $('rcRef').textContent=b.ref;
    $('rcIcs').href='api/ics?cal='+encodeURIComponent(CAL)+'&ref='+encodeURIComponent(b.ref);
    var hasEmail=!!(b.attendeeEmail||b.emailedAttendee);
    if(b.emailedAttendee){$('rcNext').textContent='A confirmation email is on its way. The host has been notified too.';}
    else if(b.emailedHost){$('rcNext').textContent='The host has been notified. Email to you is not enabled for this calendar — use the .ics below to keep the time.';}
    else{$('rcNext').textContent='No email is configured for this calendar, so nothing was sent. Download the .ics to put this on your calendar, or screenshot this receipt.';}
    $('rcFine').textContent='Cancelling frees the slot for someone else. The host sees this booking immediately.';
    reportHeight();
    notifyParent('booked');
  }

  function renderCancelled(){
    $('rcTick').textContent='\u2013';
    $('rcTitle').textContent='Booking cancelled';
    $('rcWho').textContent='That time is open again. You can book another slot.';
    $('rcNext').textContent='Nothing else to do.';
    $('rcFine').textContent='';
    $('rcIcs').hidden=true;
    $('rcCancel').hidden=true;
    var again=document.createElement('button');
    again.type='button';
    again.className='primary';
    again.textContent='Book another time';
    again.onclick=function(){location.reload();};
    $('receipt').insertBefore(again,$('rcNext'));
    reportHeight();
  }

  function notifyParent(event){
    try{window.parent&&window.parent!==window&&window.parent.postMessage({type:'opa-scheduler',event:event,cal:CAL},'*');}catch(e){}
  }
  function reportHeight(){
    try{
      var h=Math.ceil(document.body.getBoundingClientRect().height)+8;
      if(window.parent&&window.parent!==window){window.parent.postMessage({type:'opa-scheduler:height',height:h},'*');}
    }catch(e){}
  }

  function apply(data){
    state.data=data;
    state.sample=false;
    if(!state.tz){state.tz=(data.config&&data.config.timezone)||browserTz();}
    try{$('tzSelect').value=state.tz;}catch(e){}
    if(!$('tzSelect').value){state.tz=browserTz();$('tzSelect').value=state.tz;}
    state.selDay=null;
    state.month=null;
    render();
  }

  function applySample(){
    var cfg={cal:CAL,title:'Discovery call',hostName:'Daniel',note:'30 minutes, one on one. Pick any open time — it is booked the moment you confirm.',duration:30,timezone:'America/Mexico_City',days:[1,2,3,4,5],start:'09:00',end:'17:00',daysAhead:21,minNoticeHours:2};
    var slots=[];
    var now=new Date();
    var made=0;
    for(var d=1;d<12&&made<4;d++){
      var day=new Date(now.getTime()+d*86400000);
      if(day.getDay()===0||day.getDay()===6)continue;
      made++;
      for(var h=9;h<13;h++){
        var t=new Date(Date.UTC(day.getUTCFullYear(),day.getUTCMonth(),day.getUTCDate(),h+6,0));
        slots.push({id:'sample',start:t.toISOString(),taken:false});
      }
    }
    state.sample=true;
    state.data={ok:true,config:cfg,slots:slots};
    if(!state.tz){state.tz=cfg.timezone;}
    try{$('tzSelect').value=state.tz;}catch(e){}
    state.selDay=null;state.month=null;
    render();
  }

  function showLoadError(){
    $('title').textContent='Calendar unavailable';
    $('lede').textContent='Could not reach the scheduler API. Reload to try again, or contact the host directly.';
    $('facts').innerHTML='';
    $('days').innerHTML='';
    $('slots').innerHTML='';
    $('empty').hidden=false;
    $('empty').textContent='The calendar service did not answer.';
    $('hint').textContent='';
  }

  async function load(){
    try{
      var res=await fetch('api/availability?cal='+encodeURIComponent(CAL)+'&t='+Date.now(),{cache:'no-store'});
      if(!res.ok)throw new Error('HTTP '+res.status);
      var data=await res.json();
      if(!data.ok)throw new Error(data.error||'unavailable');
      apply(data);
    }catch(e){
      if(location.protocol==='blob:'||location.protocol==='file:'){applySample();return;}
      showLoadError();
    }
  }

  async function submitBooking(event){
    event.preventDefault();
    if(!state.selSlot)return;
    if(state.sample){showError('This is a static preview — deploy the worker to take real bookings.');return;}
    var name=$('fName').value.trim();
    var email=$('fEmail').value.trim();
    var note=$('fNote').value.trim();
    if(!name){showError('Please add your name.');$('fName').focus();return;}
    if(email&&!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)){showError('That email address looks incomplete.');$('fEmail').focus();return;}
    var btn=$('submit');
    btn.disabled=true;
    btn.textContent='Booking…';
    $('formErr').hidden=true;
    try{
      var res=await fetch('api/book',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cal:CAL,slotId:state.selSlot.id,name:name,email:email,note:note,tz:state.tz})});
      var data=await res.json();
      if(!res.ok||!data.ok){
        showError(data.error||'Could not book that time.');
        btn.disabled=false;
        btn.textContent='Confirm booking';
        if(res.status===409||res.status===410){await load();}
        return;
      }
      state.booking=data.booking;
      renderReceipt(data.booking);
    }catch(err){
      showError('Network problem — check your connection and try again.');
      btn.disabled=false;
      btn.textContent='Confirm booking';
    }
  }

  async function cancelBooking(){
    if(!state.booking)return;
    var btn=$('rcCancel');
    btn.disabled=true;
    btn.textContent='Cancelling…';
    try{
      var res=await fetch('api/cancel',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cal:CAL,ref:state.booking.ref})});
      var data=await res.json();
      if(res.ok&&data.ok){renderCancelled();return;}
      btn.textContent='Could not cancel — try again';
      btn.disabled=false;
    }catch(e){
      btn.textContent='Could not cancel — try again';
      btn.disabled=false;
    }
  }

  function shiftMonth(delta){
    if(!state.month)return;
    var idx=state.month.y*12+state.month.m+delta;
    var bounds=monthBounds();
    if(bounds&&(idx<bounds.min||idx>bounds.max))return;
    state.month={y:Math.floor(idx/12),m:((idx%12)+12)%12};
    renderCalendar();
  }

  $('prev').addEventListener('click',function(){shiftMonth(-1);});
  $('next').addEventListener('click',function(){shiftMonth(1);});
  $('days').addEventListener('click',function(event){
    var target=event.target.closest('.day.open');
    if(!target)return;
    state.selDay=target.getAttribute('data-day');
    $('viewForm').hidden=true;
    $('viewTimes').hidden=false;
    state.selSlot=null;
    renderCalendar();
    renderSlots();
    reportHeight();
  });
  $('slots').addEventListener('click',function(event){
    var target=event.target.closest('.slot');
    if(!target||target.disabled)return;
    var id=target.getAttribute('data-slot');
    var list=state.byDay[state.selDay]||[];
    for(var i=0;i<list.length;i++){
      if(list[i].id===id){openForm(list[i]);return;}
    }
  });
  $('back').addEventListener('click',closeForm);
  $('change').addEventListener('click',closeForm);
  $('form').addEventListener('submit',submitBooking);
  $('rcCancel').addEventListener('click',cancelBooking);
  $('tzSelect').addEventListener('change',function(){
    var next=this.value;
    if(!next||next===state.tz)return;
    state.tz=next;
    var keep=state.selDay;
    groupSlots();
    if(!state.byDay[keep]){state.selDay=state.days[0]||null;}
    if(state.selDay){state.month=keyToMonth(state.selDay);}
    renderHeader();
    renderCalendar();
    renderSlots();
    if(state.booking){renderReceipt(state.booking);}
    reportHeight();
  });

  buildTzSelect();
  state.tz=browserTz();
  try{$('tzSelect').value=state.tz;}catch(e){}
  load();
  window.addEventListener('resize',reportHeight);
  setInterval(reportHeight,1200);
})();
</script>
</body>
</html>`;

function serveWidget(env, url, mode) {
  const cal = cleanCal(url.searchParams.get('cal'));
  const html = PAGE
    .split('__MODE__').join(mode)
    .split('__CAL__').join(cal)
    .split('__SITE__').join(SITE_URL);
  return htmlResponse(html);
}

function serveEmbedScript() {
  const js = [
    '(function(){',
    '  window.addEventListener("message",function(e){',
    '    var d=e.data;',
    '    if(!d||d.type!=="opa-scheduler:height"||!d.height)return;',
    '    var frames=document.getElementsByTagName("iframe");',
    '    for(var i=0;i<frames.length;i++){',
    '      if(frames[i].contentWindow===e.source){',
    '        frames[i].style.height=Math.max(360,Math.min(2400,Math.round(d.height)))+"px";',
    '      }',
    '    }',
    '  });',
    '})();'
  ].join('\n');
  return new Response(js, {
    headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600', ...cors() }
  });
}

// ---------------------------------------------------------------------------
// Host page: bookings, availability, embed snippet
// ---------------------------------------------------------------------------
const ADMIN_PAGE = String.raw`<!DOCTYPE html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<link rel="icon" href="data:,">
<title>Scheduler admin</title>
<style>
*,*::before,*::after{box-sizing:border-box}
:root{--accent:#e2550f;--accent-soft:#fbeade;--bg:#fbf8f5;--card:#fff;--ink:#191512;--muted:#6f655c;--line:#e9e2da;--r:16px}
[data-theme=dark]{--accent:#ff7a3d;--accent-soft:#3a1c0c;--bg:#0c0b0a;--card:#161412;--ink:#f7f3ee;--muted:#a79c91;--line:#2b2622}
body{margin:0;background:var(--bg);color:var(--ink);font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;font-size:15px;line-height:1.5}
.wrap{max-width:1000px;margin:0 auto;padding:28px 18px 48px}
h1{font-size:24px;letter-spacing:-.02em;margin:0 0 4px}
.sub{color:var(--muted);font-size:13.5px;margin:0 0 22px}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);padding:18px;margin-bottom:16px}
h2{font-size:15px;margin:0 0 12px;letter-spacing:-.01em}
label{display:block;font-size:12px;font-weight:700;color:var(--muted);margin-bottom:5px;text-transform:uppercase;letter-spacing:.06em}
input,textarea,select{font:inherit;font-size:14px;color:var(--ink);background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:10px 12px;width:100%;min-height:44px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.days{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.days label{display:inline-flex;align-items:center;gap:6px;font-size:12px;text-transform:none;letter-spacing:0;background:var(--bg);border:1px solid var(--line);border-radius:999px;padding:6px 11px;color:var(--ink);font-weight:600;margin:0}
.days input{width:auto;min-height:0;margin:0}
button{font:inherit;font-weight:700;font-size:14px;border-radius:11px;border:1px solid var(--line);background:var(--card);color:var(--ink);padding:10px 16px;cursor:pointer;min-height:44px}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
button.small{padding:6px 10px;font-size:12px;min-height:36px}
table{width:100%;border-collapse:collapse;font-size:13.5px}
th{text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);padding:8px 8px;border-bottom:1px solid var(--line);white-space:nowrap}
td{padding:10px 8px;border-bottom:1px solid var(--line);vertical-align:top}
tr:last-child td{border-bottom:0}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
.scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}
pre{background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:12px;overflow-x:auto;font-size:11.5px;line-height:1.5;margin:0 0 10px}
.note{font-size:12.5px;color:var(--muted);line-height:1.5}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.pill{display:inline-block;font-size:11px;font-weight:700;padding:3px 9px;border-radius:999px;background:var(--accent-soft);color:var(--accent)}
.err{color:#c2410c;font-weight:600;font-size:13px}
</style>
<script>
(function(){
  var q=new URLSearchParams(location.search).get('theme');
  var dark=q==='dark'||(q!=='light'&&window.matchMedia&&window.matchMedia('(prefers-color-scheme:dark)').matches);
  document.documentElement.setAttribute('data-theme',dark?'dark':'light');
})();
</script>
</head>
<body>
<div class="wrap">
  <h1>Scheduler admin</h1>
  <p class="sub">Calendar <span class="mono" id="calLabel">default</span> — bookings, availability and the embed snippet.</p>

  <div class="card" id="keyCard" hidden>
    <h2>Admin key</h2>
    <p class="note">This page needs the <span class="mono">ADMIN_KEY</span> secret you set on the worker. It stays in the URL fragment of this page only.</p>
    <div class="row" style="margin-top:10px">
      <input id="keyInput" type="password" placeholder="ADMIN_KEY" style="max-width:280px">
      <button class="primary" id="keyBtn">Open</button>
    </div>
  </div>

  <div id="main" hidden>
    <div class="card">
      <h2>Availability</h2>
      <div class="grid">
        <div><label for="cTitle">Meeting name</label><input id="cTitle" maxlength="80"></div>
        <div><label for="cHost">Host name</label><input id="cHost" maxlength="60"></div>
        <div><label for="cDur">Slot length (min)</label><input id="cDur" type="number" min="5" max="240" step="5"></div>
        <div><label for="cTz">Host timezone</label><input id="cTz" placeholder="America/Mexico_City"></div>
        <div><label for="cStart">Day starts</label><input id="cStart" type="time"></div>
        <div><label for="cEnd">Day ends</label><input id="cEnd" type="time"></div>
        <div><label for="cLunchStart">Lunch from (optional)</label><input id="cLunchStart" type="time"></div>
        <div><label for="cLunchEnd">Lunch to (optional)</label><input id="cLunchEnd" type="time"></div>
        <div><label for="cAhead">Days ahead</label><input id="cAhead" type="number" min="1" max="60"></div>
        <div><label for="cNotice">Minimum notice (hours)</label><input id="cNotice" type="number" min="0" max="168"></div>
      </div>
      <div style="margin-top:12px"><label>Days open</label><div class="days" id="cDays"></div></div>
      <div style="margin-top:12px"><label for="cNote">Line under the title</label><input id="cNote" maxlength="240"></div>
      <div class="row" style="margin-top:14px">
        <button class="primary" id="saveCfg">Save availability</button>
        <span class="note" id="cfgMsg"></span>
      </div>
    </div>

    <div class="card">
      <div class="row" style="justify-content:space-between">
        <h2 style="margin:0">Bookings <span class="pill" id="bCount">0</span></h2>
        <div class="row">
          <a id="csvLink" href="#"><button class="small" type="button">Download CSV</button></a>
          <button class="small" id="refresh">Refresh</button>
        </div>
      </div>
      <div class="scroll" style="margin-top:12px">
        <table>
          <thead><tr><th>When (host time)</th><th>Name</th><th>Email</th><th>Note</th><th>Ref</th><th></th></tr></thead>
          <tbody id="bRows"></tbody>
        </table>
      </div>
      <p class="note" id="bEmpty" hidden>No bookings yet. Share the widget and they land here.</p>
    </div>

    <div class="card">
      <h2>Embed snippet</h2>
      <p class="note">Paste this where you want the calendar. Height is reported automatically by <span class="mono">embed.js</span>.</p>
      <pre id="snippet"></pre>
      <div class="row"><button class="small" id="copySnip">Copy snippet</button><span class="note" id="copyMsg"></span></div>
      <p class="note" style="margin-top:12px">Preview: <a id="previewLink" href="/embed" target="_blank" rel="noopener">open the embed</a> · <a id="pageLink" href="/" target="_blank" rel="noopener">open the full page</a></p>
    </div>
  </div>
</div>
<script>
(function(){
  var q=new URLSearchParams(location.search);
  var CAL=q.get('cal')||'default';
  var KEY=q.get('key')||'';
  var $=function(id){return document.getElementById(id);};
  var esc=function(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c];});};
  var DAYS=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

  $('calLabel').textContent=CAL;
  if(!KEY){$('keyCard').hidden=false;}
  else{$('main').hidden=false;boot();}

  $('keyBtn').addEventListener('click',function(){
    var k=$('keyInput').value.trim();
    if(!k)return;
    var next=new URL(location.href);
    next.searchParams.set('key',k);
    location.replace(next.toString());
  });

  function api(path,options){
    var url=path+(path.indexOf('?')>=0?'&':'?')+'cal='+encodeURIComponent(CAL)+'&key='+encodeURIComponent(KEY);
    return fetch(url,options||{}).then(function(res){
      return res.json().then(function(data){
        if(!res.ok)throw new Error(data.error||('HTTP '+res.status));
        return data;
      });
    });
  }

  function renderConfig(cfg){
    $('cTitle').value=cfg.title||'';
    $('cHost').value=cfg.hostName||'';
    $('cDur').value=cfg.duration||30;
    $('cTz').value=cfg.timezone||'';
    $('cStart').value=cfg.start||'09:00';
    $('cEnd').value=cfg.end||'17:00';
    $('cLunchStart').value=cfg.lunchStart||'';
    $('cLunchEnd').value=cfg.lunchEnd||'';
    $('cAhead').value=cfg.daysAhead||21;
    $('cNotice').value=cfg.minNoticeHours||0;
    $('cNote').value=cfg.note||'';
    var html='';
    var open=cfg.days||[];
    for(var i=0;i<7;i++){
      html+='<label><input type="checkbox" value="'+i+'"'+(open.indexOf(i)>=0?' checked':'')+'>'+DAYS[i]+'</label>';
    }
    $('cDays').innerHTML=html;
  }

  function renderBookings(rows){
    $('bCount').textContent=rows.length;
    $('bEmpty').hidden=rows.length>0;
    var html='';
    for(var i=0;i<rows.length;i++){
      var b=rows[i];
      html+='<tr><td><b>'+esc(b.localWhen)+'</b><br><span class="mono">'+esc(b.duration+' min')+'</span></td>'
        +'<td>'+esc(b.name)+'</td>'
        +'<td class="mono">'+esc(b.email||'—')+'</td>'
        +'<td>'+esc((b.note||'').slice(0,160))+'</td>'
        +'<td class="mono">'+esc(b.ref)+'</td>'
        +'<td><button class="small" data-slot="'+esc(b.slotId)+'">Cancel</button> <a href="api/ics?cal='+encodeURIComponent(CAL)+'&key='+encodeURIComponent(KEY)+'&slot='+encodeURIComponent(b.slotId)+'"><button class="small" type="button">.ics</button></a></td></tr>';
    }
    $('bRows').innerHTML=html;
  }

  $('bRows').addEventListener('click',function(event){
    var btn=event.target.closest('button[data-slot]');
    if(!btn)return;
    if(!confirm('Cancel this booking and free the slot?'))return;
    btn.disabled=true;
    fetch('api/cancel',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cal:CAL,slotId:btn.getAttribute('data-slot'),adminKey:KEY})})
      .then(function(r){return r.json();})
      .then(function(d){if(d.ok){loadBookings();}else{btn.disabled=false;alert(d.error||'Could not cancel');}})
      .catch(function(){btn.disabled=false;alert('Network problem');});
  });

  function loadBookings(){
    api('api/admin/bookings').then(function(data){
      renderConfig(data.config);
      renderBookings(data.bookings||[]);
      $('csvLink').href='api/admin/bookings?cal='+encodeURIComponent(CAL)+'&key='+encodeURIComponent(KEY)+'&format=csv';
    }).catch(function(err){
      $('bEmpty').hidden=false;
      $('bEmpty').textContent=err.message;
    });
  }

  $('saveCfg').addEventListener('click',function(){
    var days=[];
    var boxes=$('cDays').querySelectorAll('input');
    for(var i=0;i<boxes.length;i++){if(boxes[i].checked)days.push(+boxes[i].value);}
    var payload={cal:CAL,title:$('cTitle').value,hostName:$('cHost').value,duration:$('cDur').value,timezone:$('cTz').value,
      start:$('cStart').value,end:$('cEnd').value,lunchStart:$('cLunchStart').value,lunchEnd:$('cLunchEnd').value,
      daysAhead:$('cAhead').value,minNoticeHours:$('cNotice').value,note:$('cNote').value,days:days};
    $('cfgMsg').textContent='Saving…';
    fetch('api/admin/config?cal='+encodeURIComponent(CAL)+'&key='+encodeURIComponent(KEY),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)})
      .then(function(r){return r.json().then(function(d){if(!r.ok)throw new Error(d.error||'Save failed');return d;});})
      .then(function(d){$('cfgMsg').textContent='Saved.';renderConfig(d.config);setTimeout(function(){$('cfgMsg').textContent='';},2500);})
      .catch(function(err){$('cfgMsg').innerHTML='<span class="err">'+esc(err.message)+'</span>';});
  });

  $('refresh').addEventListener('click',loadBookings);

  function boot(){
    var origin=location.origin;
    var snippet='<iframe src="'+origin+'/embed?cal='+CAL+'" style="width:100%;border:0;height:720px" title="Book a meeting" loading="lazy"></iframe>\n<script src="'+origin+'/embed.js" async><\/script>';
    $('snippet').textContent=snippet;
    $('previewLink').href='/embed?cal='+encodeURIComponent(CAL);
    $('pageLink').href='/?cal='+encodeURIComponent(CAL);
    $('copySnip').addEventListener('click',function(){
      var done=function(){$('copyMsg').textContent='Copied.';setTimeout(function(){$('copyMsg').textContent='';},2000);};
      if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(snippet).then(done);}
      else{var t=document.createElement('textarea');t.value=snippet;document.body.appendChild(t);t.select();document.execCommand('copy');t.remove();done();}
    });
    loadBookings();
  }
})();
</script>
</body>
</html>`;

function serveAdmin(request, env, url) {
  if (!str(env && env.ADMIN_KEY)) {
    return htmlResponse('<!DOCTYPE html><html><body style="font-family:system-ui;padding:40px;max-width:640px;margin:auto">'
      + '<h1 style="font-size:20px">Admin is locked</h1>'
      + '<p>Set a secret named <code>ADMIN_KEY</code> on this worker, then reload with <code>/admin?cal=default&amp;key=YOUR_KEY</code>.</p>'
      + '<p style="color:#666">Bookings still work without it — this only gates the host view.</p>'
      + '</body></html>', 200);
  }
  return htmlResponse(ADMIN_PAGE);
}
