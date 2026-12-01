// lib/calendar-booking.js
// Google Calendar booking for the AI receptionist (built 2026-11-30).
//
// Flow:
//   1. The owner opens a signed "connect" link (in their live email, the
//      dashboard, and Andrew's NEW CLIENT LIVE alert) → Google consent →
//      /api/calendar-oauth stores a refresh token in client_calendars
//      (RLS on, no policies = service-key only) and sets clients.booking_enabled.
//   2. /api/provision rebuilds the Vapi assistant; when booking_enabled it gets
//      two function tools (check_availability, book_appointment) whose server
//      URL carries the client slug + an HMAC signature.
//   3. During a call Vapi POSTs tool-calls to /api/calendar?action=tool; we
//      read Google free/busy, offer open slots inside the owner's working
//      hours, and insert the event.
//
// Env: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, SUPABASE_SERVICE_KEY,
//      CALENDAR_LINK_SECRET (falls back to SUPABASE_WEBHOOK_SECRET).

import crypto from 'node:crypto';

export const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || 'https://aileadintel.com';
export const OAUTH_REDIRECT = `${PUBLIC_BASE_URL}/api/calendar-oauth`;
export const GOOGLE_SCOPES = [
  'openid', 'email',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.freebusy',
].join(' ');

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';

function linkSecret() {
  return process.env.CALENDAR_LINK_SECRET || process.env.SUPABASE_WEBHOOK_SECRET || '';
}

// Short HMAC so a link/tool URL can only act on the slug it was made for.
export function signSlug(slug, purpose = 'cal') {
  const s = linkSecret();
  if (!s) return '';
  return crypto.createHmac('sha256', s).update(`${purpose}:${slug}`).digest('hex').slice(0, 32);
}
export function verifySlug(slug, sig, purpose = 'cal') {
  const want = signSlug(slug, purpose);
  if (!want || !sig || String(sig).length !== want.length) return false;
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(String(sig)));
}

export function connectUrl(slug) {
  return `${PUBLIC_BASE_URL}/api/calendar?action=connect&slug=${encodeURIComponent(slug)}&sig=${signSlug(slug)}`;
}
export function toolServerUrl(slug) {
  return `${PUBLIC_BASE_URL}/api/calendar?action=tool&slug=${encodeURIComponent(slug)}&sig=${signSlug(slug, 'tool')}`;
}

// ── Supabase (service key) ──
export function sb(path, init = {}) {
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
}

export async function loadCalendar(slug) {
  const r = await sb(`client_calendars?client_slug=eq.${encodeURIComponent(slug)}&select=*&limit=1`);
  if (!r.ok) return null;
  const rows = await r.json().catch(() => []);
  return rows[0] || null;
}

// ── Google ──
export async function accessToken(refreshToken) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID || '',
      client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`google token: ${j.error || r.status}`);
  return j.access_token;
}

async function g(token, path, init = {}) {
  const r = await fetch(`https://www.googleapis.com/calendar/v3${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`google ${path.split('?')[0]}: ${(j.error && j.error.message) || r.status}`);
  return j;
}

export async function calendarTimeZone(token, calendarId = 'primary') {
  try {
    const j = await g(token, `/calendars/${encodeURIComponent(calendarId)}/events?maxResults=1`);
    return j.timeZone || '';
  } catch { return ''; }
}

// ── Time zone math without libraries ──
// Offset (ms) of `tz` at UTC instant `ms`: local wall clock minus UTC.
function tzOffset(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}
// UTC ms for wall-clock y-m-d h:min in tz.
export function zonedToUtc(y, m, d, h, min, tz) {
  const guess = Date.UTC(y, m - 1, d, h, min);
  let t = guess - tzOffset(guess, tz);
  t = guess - tzOffset(t, tz); // second pass fixes DST edges
  return t;
}
// Wall-clock parts of a UTC instant in tz.
export function wallParts(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, min: +p.minute, dow };
}
export function spokenSlot(ms, tz) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz, weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(new Date(ms)).replace(':00', '');
}

// "tomorrow", "Tuesday", "2026-12-03", "Dec 3" → {y,m,d} in tz, or null.
export function parseDay(input, tz, nowMs = Date.now()) {
  const s = String(input || '').trim().toLowerCase();
  if (!s) return null;
  const today = wallParts(nowMs, tz);
  const plus = (n) => {
    const t = Date.UTC(today.y, today.m - 1, today.d + n);
    const dt = new Date(t);
    return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
  };
  if (s === 'today') return plus(0);
  if (s === 'tomorrow') return plus(1);
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return { y: +m[1], m: +m[2], d: +m[3] };
  const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const wi = days.findIndex((w) => s.includes(w) || s.startsWith(w.slice(0, 3)));
  if (wi >= 0) {
    let n = (wi - today.dow + 7) % 7;
    if (n === 0) n = s.includes('next') ? 7 : 0;
    else if (s.includes('next')) n += 0;
    return plus(n);
  }
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  m = s.match(/([a-z]{3})[a-z]*\.?\s+(\d{1,2})/);
  if (m && months.includes(m[1])) {
    const mo = months.indexOf(m[1]) + 1;
    let y = today.y;
    if (mo < today.m || (mo === today.m && +m[2] < today.d)) y += 1;
    return { y, m: mo, d: +m[2] };
  }
  m = s.match(/^(\d{1,2})\/(\d{1,2})/);
  if (m) {
    let y = today.y;
    if (+m[1] < today.m) y += 1;
    return { y, m: +m[1], d: +m[2] };
  }
  return null;
}

function settings(cal) {
  const days = String(cal.work_days || '1,2,3,4,5').split(',').map((x) => +x).filter((x) => x >= 0 && x <= 6);
  return {
    tz: cal.time_zone || 'America/Denver',
    days: days.length ? days : [1, 2, 3, 4, 5],
    start: Number.isFinite(+cal.start_hour) ? +cal.start_hour : 8,
    end: Number.isFinite(+cal.end_hour) ? +cal.end_hour : 17,
    slot: Math.max(15, +cal.slot_minutes || 60),
    leadMs: 2 * 3600 * 1000, // never offer anything sooner than 2h out
    calendarId: cal.calendar_id || 'primary',
  };
}

async function busyRanges(token, calendarId, fromMs, toMs, tz) {
  const j = await g(token, '/freeBusy', {
    method: 'POST',
    body: JSON.stringify({ timeMin: new Date(fromMs).toISOString(), timeMax: new Date(toMs).toISOString(), timeZone: tz, items: [{ id: calendarId }] }),
  });
  const c = (j.calendars && j.calendars[calendarId]) || {};
  if (c.errors && c.errors.length) throw new Error(`freebusy: ${c.errors[0].reason}`);
  return (c.busy || []).map((b) => [Date.parse(b.start), Date.parse(b.end)]);
}

// Open slots. day = {y,m,d} or null (= search the next 7 days).
export async function findSlots(cal, token, day, { max = 4, perDay = 2, nowMs = Date.now() } = {}) {
  const st = settings(cal);
  const today = wallParts(nowMs, st.tz);
  const dayList = [];
  if (day) dayList.push(day);
  else {
    for (let n = 0; n < 10 && dayList.length < 7; n++) {
      const dt = new Date(Date.UTC(today.y, today.m - 1, today.d + n));
      dayList.push({ y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() });
    }
  }
  const candidates = [];
  for (const dd of dayList) {
    const dow = new Date(Date.UTC(dd.y, dd.m - 1, dd.d)).getUTCDay();
    if (!st.days.includes(dow)) continue;
    for (let mins = st.start * 60; mins + st.slot <= st.end * 60; mins += st.slot) {
      const s = zonedToUtc(dd.y, dd.m, dd.d, Math.floor(mins / 60), mins % 60, st.tz);
      if (s < nowMs + st.leadMs) continue;
      candidates.push({ s, e: s + st.slot * 60000, key: `${dd.y}-${dd.m}-${dd.d}` });
    }
  }
  if (!candidates.length) return { st, slots: [] };
  const busy = await busyRanges(token, st.calendarId, candidates[0].s, candidates[candidates.length - 1].e, st.tz);
  const free = candidates.filter((c) => !busy.some(([bs, be]) => c.s < be && c.e > bs));
  const out = [];
  const used = {};
  for (const c of free) {
    if (!day && (used[c.key] || 0) >= perDay) continue;
    used[c.key] = (used[c.key] || 0) + 1;
    out.push(c);
    if (out.length >= max) break;
  }
  return { st, slots: out };
}

export async function bookSlot(cal, token, startIso, details) {
  const st = settings(cal);
  const s = Date.parse(startIso);
  if (!Number.isFinite(s)) return { ok: false, reason: 'bad_time' };
  const e = s + st.slot * 60000;
  if (s < Date.now() + 30 * 60000) return { ok: false, reason: 'too_soon' };
  const busy = await busyRanges(token, st.calendarId, s, e, st.tz);
  if (busy.some(([bs, be]) => s < be && e > bs)) return { ok: false, reason: 'taken' };
  const who = details.caller_name || 'New customer';
  const what = details.service || 'Appointment';
  const lines = [
    `Booked by your AI receptionist (AI Lead Intel).`,
    details.caller_name ? `Name: ${details.caller_name}` : '',
    details.phone ? `Phone: ${details.phone}` : '',
    details.address ? `Address: ${details.address}` : '',
    details.service ? `Job: ${details.service}` : '',
    details.notes ? `Notes: ${details.notes}` : '',
  ].filter(Boolean);
  const ev = await g(token, `/calendars/${encodeURIComponent(st.calendarId)}/events`, {
    method: 'POST',
    body: JSON.stringify({
      summary: `${what} — ${who}`.slice(0, 200),
      location: details.address || undefined,
      description: lines.join('\n'),
      start: { dateTime: new Date(s).toISOString(), timeZone: st.tz },
      end: { dateTime: new Date(e).toISOString(), timeZone: st.tz },
      reminders: { useDefault: true },
    }),
  });
  return { ok: true, id: ev.id, link: ev.htmlLink, spoken: spokenSlot(s, st.tz), tz: st.tz };
}

// Prompt + tools added to the Vapi assistant when booking is on.
export function bookingPrompt() {
  return '\n\n# BOOKING APPOINTMENTS\n'
    + 'You can put appointments straight onto the owner\'s calendar.\n'
    + '- First get the caller\'s name, callback number, the service address, and what they need.\n'
    + '- Then offer: "Want me to get you on the schedule?" If yes, call check_availability. If they named a day, pass it as day (e.g. "tomorrow", "Thursday", "2026-12-04").\n'
    + '- Offer at most TWO of the returned times, in plain words. If neither works, ask what day suits them and check again.\n'
    + '- When they pick one, call book_appointment with the exact start value of that slot plus their name, number, address and the job.\n'
    + '- Only say it is booked after book_appointment says it succeeded. Then confirm the day and time once and tell them the team will see them then.\n'
    + '- If a tool fails or no times are open, do not guess — say the team will call them back shortly to lock in a time.\n'
    + '- TRUE emergencies (gas smell, flooding, active leak, no heat in dangerous cold) follow the emergency rules instead of booking a later slot.\n'
    + '- Never invent times. Never book without the caller agreeing to the exact time.';
}

export function bookingTools(slug, secret) {
  const server = secret ? { url: toolServerUrl(slug), secret } : { url: toolServerUrl(slug) };
  return [
    {
      type: 'function',
      async: false,
      server,
      messages: [{ type: 'request-start', content: 'One sec, let me check the schedule.', blocking: false }],
      function: {
        name: 'check_availability',
        description: 'Get open appointment times on the business owner\'s calendar. Returns a short list of slots, each with a spoken label and an exact start value.',
        parameters: {
          type: 'object',
          properties: {
            day: { type: 'string', description: 'Optional day the caller asked for: "today", "tomorrow", a weekday name, or YYYY-MM-DD. Leave empty for the next available times.' },
          },
        },
      },
    },
    {
      type: 'function',
      async: false,
      server,
      messages: [{ type: 'request-start', content: 'Perfect, booking that now.', blocking: false }],
      function: {
        name: 'book_appointment',
        description: 'Book the chosen slot on the owner\'s calendar. Use the exact start value returned by check_availability.',
        parameters: {
          type: 'object',
          properties: {
            start: { type: 'string', description: 'Exact start value of the chosen slot from check_availability.' },
            caller_name: { type: 'string' },
            phone: { type: 'string', description: 'Callback number, digits.' },
            address: { type: 'string', description: 'Service address.' },
            service: { type: 'string', description: 'The job in a few words, e.g. "Furnace not heating".' },
            notes: { type: 'string', description: 'Anything else the tech should know.' },
          },
          required: ['start'],
        },
      },
    },
  ];
}
