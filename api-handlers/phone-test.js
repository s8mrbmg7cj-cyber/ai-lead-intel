// api-handlers/phone-test.js — helps the owner send missed calls to their AI.
//
// POST, signed-in owner only. body.action:
//   carrier { number }       which phone company a number is on (Twilio Lookup)
//   start   { number }       rings the business number and lets it roll over
//   check   { sid, since }   did this client's AI pick that call up?
//
// The test call comes from our own demo number, and we only ever dial the
// BUSINESS number, so an AI call from that number can only have been forwarded.

import { rateLimit } from '../lib/rate-limit.js';
import { sb } from '../lib/calendar-booking.js';
import { DEMO_NUMBER, toE164 } from '../lib/fb-lead.js';

const last10 = (n) => String(n || '').replace(/\D/g, '').slice(-10);
// US numbers only: no premium (900/976) and no Caribbean/Canadian area codes.
const NOT_US = new Set('900 976 204 226 236 242 246 249 250 263 264 268 284 289 306 343 345 354 365 367 368 382 403 416 418 428 431 437 438 441 450 468 473 474 506 514 519 548 579 581 584 587 600 604 613 639 647 649 658 664 672 683 700 705 709 721 742 753 758 767 778 780 782 784 807 809 819 825 829 849 867 868 869 873 876 879 902 905 942'.split(' '));
const usNumber = (raw) => { const e = toE164(raw); return /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(e) && !NOT_US.has(e.slice(2, 5)) ? e : ''; };

function twilio(url, form) {
  const { TWILIO_ACCOUNT_SID: sid = '', TWILIO_AUTH_TOKEN: tok = '' } = process.env;
  return fetch(url.replace('{sid}', sid), {
    method: form ? 'POST' : 'GET',
    headers: { Authorization: 'Basic ' + Buffer.from(`${sid}:${tok}`).toString('base64'), ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
    body: form ? new URLSearchParams(form) : undefined,
  });
}

// Budget brands ride on a big network and use its codes.
export function carrierKey(name) {
  const n = String(name || '').toLowerCase();
  if (/t-?mobile|metro|mint|sprint|ultra|google \(?fi|tello/.test(n)) return 'tmobile';
  if (/at&t|at ?& ?t|cingular|cricket|at and t/.test(n)) return 'att';
  if (/verizon|cellco|visible|spectrum mobile|xfinity mobile|total/.test(n)) return 'verizon';
  return '';
}

export async function lookupCarrier(n) {
  const r = await twilio(`https://lookups.twilio.com/v2/PhoneNumbers/${encodeURIComponent(n)}?Fields=line_type_intelligence`);
  const t = (r.ok ? await r.json() : {}).line_type_intelligence || {};
  if (!r.ok) console.log('[phone-test] lookup', r.status);
  return { type: t.type || '', carrier: carrierKey(t.carrier_name) };
}

// Has this assistant picked up a call from our demo number since then?
export async function aiAnswered(assistantId, since) {
  const q = new URLSearchParams({ assistantId, createdAtGt: since.toISOString(), limit: '20' });
  const r = await fetch(`https://api.vapi.ai/call?${q}`, { headers: { Authorization: `Bearer ${process.env.VAPI_PRIVATE_KEY}` } }).catch(() => null);
  const v = r && r.ok ? await r.json().catch(() => []) : [];
  if (r && !r.ok) console.error('[phone-test] vapi', r.status);
  return Array.isArray(v) && v.some((x) => last10(x.customer?.number) === last10(DEMO_NUMBER));
}

async function owner(req, slug) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token || !/^[a-z0-9-]{1,100}$/.test(slug)) return null;
  const u = await fetch(`${process.env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${token}` } });
  const user = u.ok ? await u.json() : null;
  if (!user?.id) return null;
  const r = await sb(`clients?client_slug=eq.${slug}&owner_user_id=eq.${user.id}&select=id,twilio_number,vapi_assistant_id,phone_number,payment_pending,payment_status&limit=1`);
  return r.ok ? (await r.json())[0] || null : null;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const b = req.body || {};
  try {
    const c = await owner(req, String(b.client_slug || ''));
    if (!c) return res.status(401).json({ error: 'Please sign in again.' });
    if (!c.twilio_number || !c.vapi_assistant_id) return res.status(409).json({ error: 'Your AI number is still being set up. Try again in a minute.' });

    if (b.action === 'carrier') {
      const n = usNumber(b.number);
      if (!n || !rateLimit(`carrier:${c.id}`, 10, 3600).ok) return res.status(200).json({ type: '', carrier: '' });
      return res.status(200).json(await lookupCarrier(n));
    }

    if (b.action === 'start') {
      const to = usNumber(b.number);
      if (!to) return res.status(400).json({ error: 'Type the 10-digit number your customers call.' });
      if (last10(to) === last10(c.twilio_number) || last10(to) === last10(DEMO_NUMBER)) return res.status(400).json({ error: "That's your AI's number. Type the number your customers call now." });
      if (!rateLimit(`phone-test:${c.id}`, 8, 3600).ok) return res.status(429).json({ error: "That's a lot of tests. Wait an hour, or email hello@aileadintel.com and we'll help." });
      const since = new Date(Date.now() - 5000).toISOString();
      const r = await twilio('https://api.twilio.com/2010-04-01/Accounts/{sid}/Calls.json', {
        To: to, From: DEMO_NUMBER, Timeout: '55',
        Twiml: '<Response><Pause length="9"/><Say voice="Polly.Joanna-Neural">This was a test call from A I Lead Intel. Goodbye.</Say></Response>',
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { console.error('[phone-test] call', r.status, j.message || ''); return res.status(502).json({ error: "We couldn't place the test call. Try again." }); }
      return res.status(200).json({ sid: j.sid, since });
    }

    if (b.action === 'check') {
      const since = new Date(b.since);
      if (!/^CA[0-9a-f]{32}$/.test(String(b.sid || '')) || isNaN(since)) return res.status(400).json({ error: 'bad test' });
      const [answered, t] = await Promise.all([
        aiAnswered(c.vapi_assistant_id, since),
        twilio(`https://api.twilio.com/2010-04-01/Accounts/{sid}/Calls/${b.sid}.json`).then((r) => (r.ok ? r.json() : {})).catch(() => ({})),
      ]);
      if (answered) return res.status(200).json({ state: 'answered' });
      const over = ['completed', 'busy', 'failed', 'no-answer', 'canceled'].includes(t.status);
      return res.status(200).json({ state: over ? 'missed' : 'ringing', call: t.status || '' });
    }
    return res.status(400).json({ error: 'unknown action' });
  } catch (e) {
    console.error('[phone-test]', b.action, e.message);
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
}
