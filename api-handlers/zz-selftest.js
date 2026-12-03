// TEMPORARY (2026-12-02): runs one pretend customer through the live system. Remove after.
// Admin cookie only, and it only ever touches rows made by 'create' below.
import crypto from 'crypto';
import { requireAdmin } from '../lib/auth.js';
import { sb } from '../lib/calendar-booking.js';
import { textsToUs } from './provision.js';
const SITE = 'https://aileadintel.com', MAIL = 'delivered+ailtest@resend.dev', DEMO = '+19067622478', CELL = '4065550146', BIZ = 'ZZ Selftest Roofing';
const BASE = (process.env.SUPABASE_URL || '').replace(/\/$/, ''), KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SECRET_KEY;
const J = async (r) => ({ status: r.status, body: await r.json().catch(() => null) });
const post = (p, body, h = {}) => fetch(SITE + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(body) }).then(J);
const adm = (p, o = {}) => fetch(`${BASE}/auth/v1/${p}`, { ...o, headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' } }).then(J);
const one = async () => (await (await sb(`clients?notify_email=eq.${encodeURIComponent(MAIL)}&select=*&order=created_at.desc&limit=1`)).json())[0] || null;
const brief = (c) => c && Object.fromEntries(['client_slug', 'business_name', 'business_type', 'status', 'active', 'payment_status', 'payment_pending', 'ai_setup_status', 'setup_complete', 'twilio_number', 'vapi_phone_number_id', 'vapi_assistant_id', 'provision_requested_at', 'payment_external_id', 'setup_email_sent', 'service_area', 'ai_greeting'].map((k) => [k, c[k]]));
async function stripeEvent(type, object) {
  const raw = JSON.stringify({ id: 'evt_zztest_' + Date.now(), type, data: { object } }), t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', process.env.STRIPE_WEBHOOK_SECRET).update(`${t}.${raw}`).digest('hex');
  return J(await fetch(`${SITE}/api/stripe-webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': `t=${t},v1=${sig}` }, body: raw }));
}
const SUB = 'sub_zztest0000000001';
const inv = (slug, extra = {}) => ({ id: 'in_zztest', parent: { subscription_details: { subscription: SUB, metadata: { client_slug: slug } } }, ...extra });
async function login() { // sets a throwaway password server-side and signs in; nothing leaves this function but the token
  const l = await adm('admin/users?per_page=1000'), u = (l.body.users || []).find((x) => x.email === MAIL);
  if (!u) return null;
  const pw = crypto.randomBytes(18).toString('base64url');
  await adm(`admin/users/${u.id}`, { method: 'PUT', body: JSON.stringify({ password: pw }) });
  const r = await adm('token?grant_type=password', { method: 'POST', body: JSON.stringify({ email: MAIL, password: pw }) });
  return r.body.access_token || null;
}
export default async function handler(req, res) {
  if (!requireAdmin(req, res)) return;
  const b = req.body || {}, a = b.action, out = {};
  const c = await one();
  if (a === 'create') {
    const r = await post('/api/onboarding-submit', { flow: 'quick', ad: true, tz: 'America/Denver', industry: 'roofing', notify_email: 'zztest@aileadintel.com', transfer_primary: CELL, missed_calls: 3, job_value: 2000 });
    const slug = (await (await sb(`clients?notify_email=eq.zztest%40aileadintel.com&phone_number=like.*0146&select=id,client_slug&order=created_at.desc&limit=1`)).json())[0] || (await (await sb('clients?notify_email=eq.zztest%40aileadintel.com&select=id,client_slug&order=created_at.desc&limit=1')).json())[0];
    if (slug) await sb(`clients?id=eq.${slug.id}`, { method: 'PATCH', body: JSON.stringify({ notify_email: MAIL, report_email: MAIL }) });
    return res.json({ status: r.status, ok: /^https:\/\/checkout\.stripe\.com/.test(r.body?.checkout_url || ''), err: r.body?.error, row: brief(await one()) });
  }
  if (a === 'old') { // what earlier tests left behind
    const q = async (t, f, s) => (await sb(`${t}?${f}&select=${s}`)).json();
    return res.json({ clients: (await q('clients', 'order=created_at.desc&limit=30', 'created_at,client_slug,business_name,notify_email,status,payment_status,payment_external_id,paid_at')).map((x) => ({ ...x, notify_email: String(x.notify_email || '').replace(/^(..).*(\+[^@]*)?(@.*)$/, '$1…$2$3'), payment_external_id: String(x.payment_external_id || '').slice(0, 8) })),
      leads: (await q('leads', 'order=created_at.desc&limit=30', 'created_at,business_name,source,status,notes,email')).map((x) => ({ ...x, email: String(x.email || '').replace(/^(..).*(@.*)$/, '$1…$2') })) });
  }
  if (a === 'texts') { // every number we own stops chatting by text
    const V = async (p, o = {}) => (await fetch('https://api.vapi.ai' + p, { ...o, headers: { Authorization: `Bearer ${process.env.VAPI_PRIVATE_KEY}`, 'Content-Type': 'application/json' } })).json();
    const pool = (await (await sb('phone_pool?select=phone_number')).json()).map((x) => x.phone_number);
    const vn = await V('/phone-number?limit=100'); out.vapi = [];
    for (const n of vn.filter((x) => x.number === DEMO || pool.includes(x.number))) out.vapi.push([n.number, (await V(`/phone-number/${n.id}`, { method: 'PATCH', body: JSON.stringify({ smsEnabled: false }) })).smsEnabled]);
    out.twilio = []; for (const n of [...pool, DEMO]) out.twilio.push([n, await textsToUs(n)]);
    return res.json(out);
  }
  if (a === 'ping') { // a text to a number should now get no AI reply
    const { TWILIO_ACCOUNT_SID: s, TWILIO_AUTH_TOKEN: k } = process.env, H = { Authorization: 'Basic ' + Buffer.from(`${s}:${k}`).toString('base64') }, U = `https://api.twilio.com/2010-04-01/Accounts/${s}/Messages.json`;
    if (b.send) return res.json(await J(await fetch(U, { method: 'POST', headers: H, body: new URLSearchParams({ To: DEMO, From: b.send, Body: 'AI Lead Intel: test text, no reply needed. Reply STOP to opt out.' }) })).then((x) => [x.status, x.body.status, x.body.message]));
    return res.json((await J(await fetch(U + '?PageSize=12', { headers: H }))).body.messages.map((m) => [m.date_created.slice(5, 25), m.from.slice(-4), m.to.slice(-4), m.direction, m.status, m.error_code, m.body.slice(0, 50)]));
  }
  if (a === 'cleanup') {
    for (const x of await (await sb(`clients?notify_email=in.(${encodeURIComponent(`"${MAIL}","zztest@aileadintel.com"`)})&select=id,onboarding_id,twilio_number,payment_external_id,client_slug`)).json()) {
      if (x.twilio_number || /^sub_(?!zztest)/.test(x.payment_external_id || '')) { out[x.client_slug] = 'SKIPPED, still has a number or a real subscription'; continue; }
      await sb(`calls?client_uuid=eq.${x.id}`, { method: 'DELETE' });
      const d = await sb(`clients?id=eq.${x.id}`, { method: 'DELETE' }); out[x.client_slug] = d.status;
      if (x.onboarding_id) await sb(`client_onboarding?id=eq.${x.onboarding_id}`, { method: 'DELETE' });
    }
    out.leads = (await sb('leads?email=eq.zztest%40aileadintel.com', { method: 'DELETE' })).status;
    const l = await adm('admin/users?per_page=1000'); out.logins = [];
    for (const u of (l.body.users || []).filter((x) => x.email === MAIL)) out.logins.push((await adm(`admin/users/${u.id}`, { method: 'DELETE' })).status);
    return res.json(out);
  }
  if (!c) return res.status(404).json({ error: 'create first' });
  const slug = c.client_slug;
  if (a === 'show') return res.json({ row: brief(c), calls: await (await sb(`calls?client_uuid=eq.${c.id}&select=created_at,caller_name,caller_number,duration_seconds,lead_score,outcome,summary,ended_reason&order=created_at.desc&limit=5`)).json() });
  if (a === 'pay') return res.json({ r: await stripeEvent('checkout.session.completed', { id: 'cs_zztest', client_reference_id: slug, metadata: { client_slug: slug }, subscription: SUB }), row: brief(await one()) });
  if (a === 'bill') {
    const f = async (n, t, o) => { const r = await stripeEvent(t, o); const x = await one(); out[n] = [r.body, x.status, x.active, x.payment_status]; };
    await f('card fails, Stripe will retry', 'invoice.payment_failed', inv(slug, { next_payment_attempt: Math.floor(Date.now() / 1000) + 86400 }));
    await f('card recovers', 'invoice.paid', inv(slug));
    await f('card fails for good', 'invoice.payment_failed', inv(slug, { next_payment_attempt: null }));
    await f('they pay later', 'invoice.paid', inv(slug));
    return res.json(out);
  }
  if (a === 'late') { const r = await stripeEvent('invoice.paid', inv(slug)); const x = await one(); return res.json([r.body, x.status, x.active]); }
  if (a === 'owner') {
    const pw = crypto.randomBytes(18).toString('base64url');
    const mk = await post('/api/auth-link-user', { email: MAIL, password: pw, client_slug: slug }); out.create_password = [mk.status, mk.body];
    const t = await login(); out.signed_in = !!t; if (!t) return res.json(out);
    const H = { apikey: process.env.SUPABASE_ANON_KEY || 'sb_publishable_GI1rZV3MZvCdL5Lvz9NNfA_bTjQQSbY', Authorization: `Bearer ${t}` }, A = { Authorization: `Bearer ${t}` };
    const rows = await (await fetch(`${BASE}/rest/v1/clients?select=client_slug`, { headers: H })).json(); out.rows_they_can_see = rows;
    const wr = await fetch(`${BASE}/rest/v1/clients?client_slug=eq.${slug}`, { method: 'PATCH', headers: { ...H, 'Content-Type': 'application/json', Prefer: 'return=representation' }, body: '{"plan":"pro"}' }); out.direct_write_blocked = [wr.status, await wr.text()];
    const sv = await post('/api/save-setup', { client_slug: slug, quick: { business_name: BIZ, industry: 'roofing', jobs: ['Leak repair', 'Roof replacement'], service_area: 'Missoula, Lolo', ring: 'any', tz: 'America/Denver', estimate: 'free', estimate_fee: '', emergencies: ['Active leak'], not_done: 'Gutters', sms_opt_in: true, sms_cell: DEMO } }, A); out.finish_page_save = [sv.status, sv.body];
    const mt = await post('/api/save-setup', { client_slug: slug, phone_setup_method: 'forward' }, A); out.phone_setup_save = [mt.status, mt.body];
    const cr = await post('/api/phone-test', { client_slug: slug, action: 'carrier', number: DEMO }, A); out.carrier = [cr.status, cr.body];
    const x = await post('/api/save-setup', { client_slug: 'aileadintel', phone_setup_method: 'forward' }, A); out.other_account_blocked = [x.status, x.body];
    const fp = await post('/api/forgot-password', { email: MAIL }); out.forgot = [fp.status, fp.body];
    await sb(`clients?id=eq.${c.id}`, { method: 'PATCH', body: JSON.stringify({ forwarding_number: DEMO }) }); // alerts ring our own demo line, not a stranger
    out.row = brief(await one()); return res.json(out);
  }
  const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: tok } = process.env, tw = (p, form) => fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/${p}`, { method: form ? 'POST' : 'GET', headers: { Authorization: 'Basic ' + Buffer.from(`${sid}:${tok}`).toString('base64'), ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) }, body: form ? new URLSearchParams(form) : undefined }).then(J);
  if (a === 'call') {
    const tf = (await tw('IncomingPhoneNumbers.json?PageSize=50')).body.incoming_phone_numbers.map((n) => n.phone_number).find((n) => /^\+18(00|33|44|55|66|77|88)/.test(n));
    const r = await tw('Calls.json', { To: c.twilio_number, From: tf, Twiml: `<Response><Pause length="9"/>${b.lines.map((l) => `<Say voice="Polly.Joanna-Neural">${String(l).replace(/[<>&"]/g, '')}</Say><Pause length="8"/>`).join('')}<Hangup/></Response>` });
    return res.json({ from: tf, status: r.status, sid: r.body.sid, err: r.body.message });
  }
  if (a === 'after') {
    const l = await (await fetch(`https://api.vapi.ai/call?assistantId=${c.vapi_assistant_id}&limit=2`, { headers: { Authorization: `Bearer ${process.env.VAPI_PRIVATE_KEY}` } })).json();
    out.vapi = l.map((x) => ({ at: x.createdAt, status: x.status, ended: x.endedReason, transcript: x.artifact?.transcript || x.transcript, data: x.analysis?.structuredData }));
    const from = encodeURIComponent(c.twilio_number);
    out.alert_calls = (await tw(`Calls.json?From=${from}&PageSize=3`)).body.calls?.map((x) => [x.start_time, x.to.slice(-4), x.status, x.duration]);
    out.texts = (await tw(`Messages.json?From=${from}&PageSize=4`)).body.messages?.map((x) => [x.date_created, x.to.slice(-4), x.status, x.error_code, x.body]);
    const m = await (await fetch('https://api.resend.com/emails?limit=30', { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` } })).json();
    out.emails = (m.data || []).filter((x) => /ailtest/.test(String(x.to)) || /NEW CLIENT|New client|Payment|cancel/i.test(x.subject)).map((x) => [x.created_at, /ailtest/.test(String(x.to)) ? 'customer' : 'Andrew', x.subject, x.last_event]); out.mail_err = m.message;
    return res.json(out);
  }
  if (a === 'cancel') { const t = await login(); const r = await post('/api/cancel-subscription', { client_slug: slug }, { Authorization: `Bearer ${t}` }); return res.json({ r, row: brief(await one()) }); }
  return res.status(400).json({ error: 'unknown action' });
}
