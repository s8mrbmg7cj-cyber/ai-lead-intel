// api-handlers/calendar.js — Google Calendar booking endpoints.
//   GET  /api/calendar?action=connect&slug&sig     → redirect to Google consent
//   GET  /api/calendar-oauth?code&state            → store token, rebuild assistant
//   GET  /api/calendar?action=status&slug&sig      → {connected, email}
//   GET  /api/calendar?action=disconnect&slug&sig  → remove + rebuild
//   GET  /api/calendar?action=mylink (Bearer)      → dashboard: connect link + status
//   GET  /api/calendar?action=test&slug&sig        → next open slots (owner check)
//   POST /api/calendar?action=tool&slug&sig        → Vapi tool-calls
// See lib/calendar-booking.js for the whole design.

import {
  GOOGLE_SCOPES, OAUTH_REDIRECT, toolServerUrl, PUBLIC_BASE_URL, verifySlug, signSlug, connectUrl, sb,
  loadCalendar, accessToken, calendarTimeZone, parseDay, findSlots, bookSlot, spokenSlot,
} from '../lib/calendar-booking.js';
import { requireAdmin } from '../lib/auth.js';

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'sb_publishable_GI1rZV3MZvCdL5Lvz9NNfA_bTjQQSbY';

function page(res, status, title, body) {
  res.status(status).setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;background:#0b1220;color:#e8eefc;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:16px}
.c{max-width:460px;background:#121b2e;border:1px solid #24314d;border-radius:16px;padding:28px}h1{font-size:22px;margin:0 0 12px}p{line-height:1.5;color:#b9c6e4}a{color:#7fb2ff}</style></head>
<body><div class="c"><h1>${title}</h1>${body}</div></body></html>`);
}

async function rebuildAssistant(slug) {
  const secret = process.env.SUPABASE_WEBHOOK_SECRET || '';
  if (!secret) return { ok: false, error: 'no internal secret' };
  try {
    const r = await fetch(`${PUBLIC_BASE_URL}/api/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-internal-secret': secret },
      body: JSON.stringify({ client_slug: slug }),
    });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, ...j };
  } catch (e) { return { ok: false, error: e.message }; }
}

async function clientRow(slug, select = 'client_slug,business_name,vapi_assistant_id,twilio_number,booking_enabled') {
  const r = await sb(`clients?client_slug=eq.${encodeURIComponent(slug)}&select=${select}&limit=1`);
  const rows = r.ok ? await r.json().catch(() => []) : [];
  return rows[0] || null;
}

async function setBooking(slug, on) {
  await sb(`clients?client_slug=eq.${encodeURIComponent(slug)}`, { method: 'PATCH', body: JSON.stringify({ booking_enabled: on }) });
}

// ── OAuth callback (route: calendar-oauth) ──
export async function calendarOauth(req, res) {
  const { code, state, error } = req.query || {};
  if (error) return page(res, 400, 'Calendar not connected', `<p>Google said: ${String(error).replace(/[<>&]/g, '')}. You can close this and try the link again.</p>`);
  const [slug, sig] = String(state || '').split('.');
  if (!slug || !verifySlug(slug, sig)) return page(res, 400, 'Link expired', '<p>This connect link is not valid. Ask us for a fresh one.</p>');
  try {
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(code || ''),
        client_id: process.env.GOOGLE_CLIENT_ID || '',
        client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
        redirect_uri: OAUTH_REDIRECT,
        grant_type: 'authorization_code',
      }),
    });
    const tok = await r.json().catch(() => ({}));
    if (!r.ok || !tok.access_token) throw new Error(tok.error_description || tok.error || `token ${r.status}`);
    const granted = String(tok.scope || '');
    if (!granted.includes('calendar.events') || !granted.includes('calendar.freebusy')) {
      return page(res, 400, 'Almost — tick the calendar boxes',
        `<p>Google didn't give us calendar access. Open the link again and, on the Google screen, tick <b>both</b> calendar checkboxes.</p><p><a href="${connectUrl(slug)}">Try again</a></p>`);
    }
    let email = '';
    try { email = JSON.parse(Buffer.from(String(tok.id_token || '').split('.')[1] || '', 'base64url').toString()).email || ''; } catch {}
    const existing = await loadCalendar(slug);
    const refresh = tok.refresh_token || (existing && existing.refresh_token);
    if (!refresh) throw new Error('Google returned no refresh token');
    const tz = (await calendarTimeZone(tok.access_token)) || (existing && existing.time_zone) || 'America/Denver';
    const up = await sb('client_calendars?on_conflict=client_slug', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({ client_slug: slug, google_email: email, refresh_token: refresh, time_zone: tz, connected_at: new Date().toISOString() }),
    });
    if (!up.ok) throw new Error(`save ${up.status} ${(await up.text()).slice(0, 200)}`);
    await setBooking(slug, true);
    const client = await clientRow(slug);
    const rebuilt = client && client.vapi_assistant_id ? await rebuildAssistant(slug) : { ok: true, skipped: 'no assistant yet' };
    console.log('[calendar] connected', slug, email, tz, 'rebuild:', rebuilt.ok, rebuilt.error || '');
    return page(res, 200, '✅ Calendar connected',
      `<p>You're done. Your AI now books jobs straight onto <b>${email || 'your Google Calendar'}</b>.</p>
       <p>It only offers your open times — Monday–Friday, 8am–5pm, 1-hour slots — and every booking lands on your calendar with the customer's name, number, address and job.</p>
       <p style="font-size:13px">Want different hours? Email <a href="mailto:hello@aileadintel.com">hello@aileadintel.com</a>.</p>
       <a href="${PUBLIC_BASE_URL}/dashboard/${encodeURIComponent(slug)}" style="display:block;text-align:center;margin-top:18px;padding:13px;border-radius:12px;background:linear-gradient(135deg,#ff6a00,#ff9a00);color:#fff;font-weight:700;text-decoration:none">Go to my dashboard →</a>`);
  } catch (e) {
    console.error('[calendar] oauth error', slug, e.message);
    return page(res, 500, 'Something went wrong', `<p>We couldn't finish connecting your calendar (${String(e.message).replace(/[<>&]/g, '')}). <a href="${connectUrl(slug)}">Try again</a>.</p>`);
  }
}

// ── Vapi tool-calls ──
async function handleTool(req, res, slug) {
  const want = process.env.VAPI_WEBHOOK_SECRET || '';
  if (want && req.headers['x-vapi-secret'] && req.headers['x-vapi-secret'] !== want) {
    return res.status(401).json({ error: 'bad secret' });
  }
  const body = typeof req.body === 'object' && req.body ? req.body : JSON.parse(req.body || '{}');
  const msg = body.message || {};
  const calls = msg.toolCallList || (msg.toolWithToolCallList || []).map((t) => t.toolCall) || [];
  const results = [];
  const cal = await loadCalendar(slug);
  let token = null;
  for (const tc of calls) {
    const id = tc.id;
    const name = (tc.function && tc.function.name) || tc.name;
    let args = (tc.function && tc.function.arguments) || tc.arguments || {};
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
    let result;
    try {
      if (!cal) throw new Error('calendar not connected');
      token = token || await accessToken(cal.refresh_token);
      if (name === 'check_availability') {
        const day = args.day ? parseDay(args.day, cal.time_zone || 'America/Denver') : null;
        const { st, slots } = await findSlots(cal, token, day);
        if (!slots.length) {
          result = day
            ? `No open times that day. Ask the caller for another day and check again.`
            : `No open times in the next week. Tell the caller the team will call them back to schedule.`;
        } else {
          result = `Open times (offer at most two): `
            + slots.map((s) => `${spokenSlot(s.s, st.tz)} [start=${new Date(s.s).toISOString()}]`).join('; ')
            + `. Pass the exact start value to book_appointment.`;
        }
      } else if (name === 'book_appointment') {
        const r = await bookSlot(cal, token, args.start, args);
        if (r.ok) {
          result = `BOOKED for ${r.spoken}. Confirm that time to the caller once.`;
          console.log('[calendar] booked', slug, r.id);
        } else if (r.reason === 'taken') {
          result = 'That time was just taken. Call check_availability again and offer new times.';
        } else {
          result = 'Could not book that time. Tell the caller the team will call back shortly to confirm a time.';
        }
      } else {
        result = 'Unknown tool.';
      }
    } catch (e) {
      console.error('[calendar] tool error', slug, name, e.message);
      result = 'The calendar is not available right now. Take their details and tell them the team will call back shortly to schedule.';
    }
    results.push({ toolCallId: id, result });
  }
  return res.status(200).json({ results });
}

async function userFromBearer(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SUPABASE_ANON_KEY, Authorization: h } });
  return r.ok ? r.json() : null;
}

export default async function calendar(req, res) {
  const q = req.query || {};
  const action = String(q.action || '');
  const slug = String(q.slug || '');

  if (action === 'mylink') {
    const user = await userFromBearer(req);
    if (!user || !user.id) return res.status(401).json({ error: 'not signed in' });
    const want = String(q.slug || '');
    const r = await sb(`clients?owner_user_id=eq.${encodeURIComponent(user.id)}${want ? `&client_slug=eq.${encodeURIComponent(want)}` : ''}&select=client_slug,booking_enabled&limit=1`);
    const row = r.ok ? (await r.json().catch(() => []))[0] : null;
    if (!row) return res.status(404).json({ error: 'no client' });
    const cal = await loadCalendar(row.client_slug);
    return res.status(200).json({
      connected: !!cal, email: cal ? cal.google_email : '', connect_url: connectUrl(row.client_slug),
      disconnect_url: `${PUBLIC_BASE_URL}/api/calendar?action=disconnect&slug=${encodeURIComponent(row.client_slug)}&sig=${signSlug(row.client_slug)}`,
    });
  }

  // Andrew (admin cookie) → a client's connect link + status, for setup/testing.
  if (action === 'adminlink') {
    if (!requireAdmin(req, res)) return;
    if (!slug) return res.status(400).json({ error: 'slug required' });
    const cal = await loadCalendar(slug);
    return res.status(200).json({
      slug, connected: !!cal, email: cal ? cal.google_email : '', connect_url: connectUrl(slug),
      test_url: `${PUBLIC_BASE_URL}/api/calendar?action=test&slug=${encodeURIComponent(slug)}&sig=${signSlug(slug)}`,
      tool_url: toolServerUrl(slug),
    });
  }

  if (action === 'tool') {
    if (!slug || !verifySlug(slug, q.sig, 'tool')) return res.status(403).json({ error: 'bad signature' });
    return handleTool(req, res, slug);
  }

  if (!slug || !verifySlug(slug, q.sig)) return page(res, 403, 'Link not valid', '<p>This link is not valid. Ask us for a fresh one.</p>');

  if (action === 'connect') {
    if (!process.env.GOOGLE_CLIENT_ID) return page(res, 503, 'Coming soon', '<p>Calendar booking is being switched on. Try this link again in a little while.</p>');
    const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      redirect_uri: OAUTH_REDIRECT,
      response_type: 'code',
      scope: GOOGLE_SCOPES,
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state: `${slug}.${q.sig}`,
    });
    res.statusCode = 302;
    res.setHeader('Location', url);
    return res.end();
  }

  if (action === 'status') {
    const cal = await loadCalendar(slug);
    return res.status(200).json({ connected: !!cal, email: cal ? cal.google_email : '', time_zone: cal ? cal.time_zone : '' });
  }

  if (action === 'test') {
    const cal = await loadCalendar(slug);
    if (!cal) return res.status(200).json({ connected: false });
    try {
      const token = await accessToken(cal.refresh_token);
      const { st, slots } = await findSlots(cal, token, q.day ? parseDay(q.day, cal.time_zone) : null);
      return res.status(200).json({ connected: true, tz: st.tz, slots: slots.map((s) => spokenSlot(s.s, st.tz)) });
    } catch (e) {
      return res.status(200).json({ connected: true, error: e.message });
    }
  }

  if (action === 'disconnect') {
    await sb(`client_calendars?client_slug=eq.${encodeURIComponent(slug)}`, { method: 'DELETE' });
    await setBooking(slug, false);
    const client = await clientRow(slug);
    if (client && client.vapi_assistant_id) await rebuildAssistant(slug);
    return page(res, 200, 'Calendar disconnected', '<p>Your AI receptionist will stop booking and go back to taking messages.</p>');
  }

  return res.status(404).json({ error: 'unknown action' });
}
