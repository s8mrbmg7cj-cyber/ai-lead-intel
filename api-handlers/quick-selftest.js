// TEMPORARY (2026-12-02): end-to-end check of the short signup with one pretend
// business. Only ever touches the slug below. Remove after Andrew's test.
import crypto from 'crypto';
import { sb } from '../lib/calendar-booking.js';
import { readQuick, quickConfig } from '../lib/quick-setup.js';
import { lookupCarrier, aiAnswered } from './phone-test.js';
import { toE164, processLead, startUrl } from '../lib/fb-lead.js';
import { buildAssistantPayload } from './provision.js';

const HASH = 'e4add4e181fbc3c0bbbbf5fac54305dd4fb094008e03faedddaf1766d39f6fe7';
const SLUG = 'young-test-plumbing';
const SITE = 'https://aileadintel.com';

export default async function handler(req, res) {
  const t = String(req.headers['x-selftest'] || '');
  if (req.method !== 'POST' || crypto.createHash('sha256').update(t).digest('hex') !== HASH) return res.status(404).json({ error: 'Not found' });
  const b = req.body || {};
  const row = async () => (await (await sb(`clients?client_slug=eq.${SLUG}&select=*&limit=1`)).json())[0] || null;
  if (b.action === 'create') { // the real signup endpoint, with Andrew's own saved cell
    const me = (await (await sb('clients?client_slug=eq.aileadintel&select=forwarding_number&limit=1')).json())[0];
    const r = await fetch(`${SITE}/api/onboarding-submit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...b.form, flow: 'quick', transfer_primary: me.forwarding_number, business_phone: me.forwarding_number }) });
    const j = await r.json();
    return res.status(200).json({ status: r.status, slug: j.client_slug, checkout: String(j.checkout_url || '').slice(0, 40), error: j.error });
  }
  if (b.action === 'pay') { // what the Stripe webhook does after a real checkout
    const c = await row(); if (!c) return res.status(404).json({ error: 'no row' });
    await sb(`clients?id=eq.${c.id}`, { method: 'PATCH', body: JSON.stringify({ payment_status: 'paid', payment_pending: false, status: 'active', active: true, paid_at: new Date().toISOString(), provision_requested_at: new Date().toISOString() }) });
    const r = await fetch(`${SITE}/api/provision`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-internal-secret': process.env.SUPABASE_WEBHOOK_SECRET || '' }, body: JSON.stringify({ client_slug: SLUG }) });
    return res.status(200).json({ status: r.status, out: await r.json() });
  }
  if (b.action === 'show') {
    const c = await row(); if (!c) return res.status(200).json(null);
    const calls = await (await sb(`calls?client_uuid=eq.${c.id}&select=created_at,caller_name,duration_seconds,lead_score,summary,ended_reason&order=created_at.desc&limit=5`)).json();
    for (const k of ['ai_prompt', 'phone_number', 'forwarding_number', 'notify_email', 'ntfy_topic', 'payment_external_id', 'report_email', 'notes']) c[k] = c[k] ? `[${String(c[k]).length} chars]` : c[k];
    return res.status(200).json({ ...c, calls });
  }
  if (b.action === 'probe') { // the two outside lookups /phone-setup relies on
    const c = await row();
    return res.status(200).json({ lookup: await lookupCarrier(toE164(c.forwarding_number)), answered: await aiAnswered(c.vapi_assistant_id, new Date(b.since)) });
  }
  if (b.action === 'replay') { // re-send the customer test call as if it came from an outside number
    const c = await row();
    const l = await (await fetch(`https://api.vapi.ai/call?assistantId=${c.vapi_assistant_id}&limit=5`, { headers: { Authorization: `Bearer ${process.env.VAPI_PRIVATE_KEY}` } })).json();
    const x = l.find((k) => String(k.customer?.number || '').slice(-10) !== '9067622478');
    const secs = Math.round((new Date(x.endedAt) - new Date(x.startedAt)) / 1000);
    const r = await fetch(`${SITE}/api/vapi/call-ended`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-vapi-secret': process.env.VAPI_WEBHOOK_SECRET || '' }, body: JSON.stringify({ message: { type: 'end-of-call-report', durationSeconds: secs, endedReason: x.endedReason, transcript: x.artifact?.transcript || x.transcript, summary: x.analysis?.summary, analysis: x.analysis, call: { id: x.id, assistantId: x.assistantId, phoneNumberId: x.phoneNumberId, customer: { number: '+12085550142' } } } }) });
    return res.status(200).json({ status: r.status, out: await r.json() });
  }
  if (b.action === 'score') { // what type is the live column, and has any real call ever saved?
    const t = async (v) => { const r = await sb(`calls?lead_score=eq.${v}&select=id&limit=1`); return [r.status, (await r.text()).slice(0, 160)]; };
    const n = await sb('calls?select=created_at,lead_score,duration_seconds&order=created_at.desc&limit=5');
    return res.status(200).json({ hot: await t('HOT'), one: await t('1'), last: await n.json() });
  }
  if (b.action === 'lead') { // a new-form lead with Andrew's own details, through the real lead path
    const me = (await (await sb('clients?client_slug=eq.aileadintel&select=forwarding_number&limit=1')).json())[0];
    const out = await processLead({ lead_id: 'zzquick' + b.n, name: 'Andrew Young', phone: me.forwarding_number, email: b.email, business_name: 'Young Test Plumbing', trade: 'Plumbing' }, { test: true });
    return res.status(200).json({ ...out, start: out.id ? startUrl(out.id) : '' });
  }
  if (b.action === 'mail') {
    const r = await fetch('https://api.resend.com/emails?limit=12', { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` } });
    const j = await r.json(); return res.status(200).json({ status: r.status, err: j.message, list: (j.data || []).filter((m) => /ailtest/.test(String(m.to))).map((m) => [m.created_at, m.subject, m.last_event]) });
  }
  if (b.action === 'vapi') {
    const c = await row();
    const l = await (await fetch(`https://api.vapi.ai/call?assistantId=${c.vapi_assistant_id}&limit=5`, { headers: { Authorization: `Bearer ${process.env.VAPI_PRIVATE_KEY}` } })).json();
    return res.status(200).json(await Promise.all(l.map(async (x) => ({ at: x.createdAt, status: x.status, ended: x.endedReason, from: String(x.customer?.number || '').slice(-4), pool: (await (await sb(`phone_pool?phone_number=eq.${encodeURIComponent(x.customer?.number || 'x')}&select=id`)).json()).length, transcript: x.artifact?.transcript || x.transcript, data: x.analysis?.structuredData }))));
  }
  if (b.action === 'chat') { // text a would-be assistant; nothing is created or dialled
    const a = buildAssistantPayload({ business_name: b.form.business_name, client_slug: SLUG, forwarding_number: '+12085550142', ...quickConfig(readQuick(b.form)), ...(b.hours ? { transfer_destination: b.hours } : {}) });
    const out = []; let prev;
    for (const input of b.say) {
      const r = await fetch('https://api.vapi.ai/chat', { method: 'POST', headers: { Authorization: `Bearer ${process.env.VAPI_PRIVATE_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ assistant: a, input, ...(prev ? { previousChatId: prev } : {}) }) });
      const j = await r.json(); if (!r.ok) return res.status(200).json({ status: r.status, j, out });
      prev = j.id; out.push({ input, output: (j.output || []).map((m) => m.content || m.toolCalls || m.tool_calls || m) });
    }
    return res.status(200).json(out);
  }
  if (b.action === 'call') { // a real recorded-free call into the pretend business's AI from an outside-looking line
    const c = await row();
    const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: tok } = process.env;
    const esc = (x) => String(x).replace(/[<>&"']/g, '');
    const twiml = `<Response><Pause length="9"/>${b.lines.map((l) => `<Say voice="Polly.Joanna-Neural">${esc(l)}</Say><Pause length="${Number(b.gap) || 8}"/>`).join('')}<Hangup/></Response>`;
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json`, { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(`${sid}:${tok}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ To: c.twilio_number, From: b.own ? '+19067622478' : process.env.TWILIO_TOLL_FREE_NUMBER || process.env.TWILIO_PHONE_NUMBER, Twiml: twiml, ...(b.rec ? { Record: 'true', RecordingChannels: 'dual' } : {}) }) });
    const j = await r.json(); return res.status(200).json({ status: r.status, sid: j.sid, error: j.message });
  }
  const V = async (path, o = {}) => (await fetch('https://api.vapi.ai' + path, { ...o, headers: { Authorization: `Bearer ${process.env.VAPI_PRIVATE_KEY}`, 'Content-Type': 'application/json' } })).json();
  if (b.action === 'list') return res.status(200).json((await V('/assistant?limit=100')).map((a) => ({ id: a.id, name: a.name, voice: a.voice, model: a.model?.model, first: a.firstMessage, tools: (a.model?.tools || []).length, created: a.createdAt })));
  if (b.action === 'tryvoice') { // pretend business only: new settings, no reports or transfers, so nobody's phone rings
    const c = await row(); const a = buildAssistantPayload({ ...c, ...(b.client || {}), offer_urgent_transfer: false });
    delete a.server; a.serverMessages = [];
    if (b.voice) a.voice = b.voice;
    if (b.model) a.model = { ...a.model, ...b.model };
    if (b.extra) Object.assign(a, b.extra);
    const j = await V(`/assistant/${c.vapi_assistant_id}`, { method: 'PATCH', body: JSON.stringify({ ...a, server: null }) });
    return res.status(200).json({ voice: j.voice, model: j.model?.model, server: j.server, msg: j.message });
  }
  if (b.action === 'aicall') { // an AI pretending to be a customer phones the pretend business; recorded on the caller's side
    const c = await row(); const nums = await V('/phone-number?limit=100');
    const from = nums.find((p) => String(p.number).slice(-10) === '9067622478');
    const j = await V('/call', { method: 'POST', body: JSON.stringify({ phoneNumberId: from.id, customer: { number: c.twilio_number }, assistant: {
      name: 'Test customer', firstMessageMode: 'assistant-waits-for-user', maxDurationSeconds: 200, serverMessages: [], endCallFunctionEnabled: true,
      model: { provider: 'anthropic', model: 'claude-haiku-5-5', messages: [{ role: 'system', content: b.persona }] },
      voice: { provider: 'vapi', voiceId: 'Neil', version: 2 }, transcriber: { provider: 'deepgram', model: 'flux-general-en', language: 'en' }, artifactPlan: { recordingEnabled: true } } }) });
    return res.status(200).json({ id: j.id, msg: j.message });
  }
  if (b.action === 'airesult') {
    const x = await V(`/call/${encodeURIComponent(b.id)}`); const a = x.artifact || {};
    if (b.wav) {
      const r = await fetch(`https://api.vapi.ai/call/${encodeURIComponent(b.id)}/mono-recording`, { headers: { Authorization: `Bearer ${process.env.VAPI_PRIVATE_KEY}` } });
      const buf = Buffer.from(await r.arrayBuffer()); return res.status(200).json({ s: r.status, type: r.headers.get('content-type'), err: r.ok ? '' : buf.toString().slice(0, 300), len: buf.length, b64: r.ok ? buf.subarray(b.from || 0, (b.from || 0) + 3000000).toString('base64') : '' });
    }
    return res.status(200).json({ status: x.status, ended: x.endedReason, transcript: a.transcript, rec: a.recordingUrl, stereo: a.stereoRecordingUrl });
  }
  if (b.action === 'cleanup') { // only this pretend business; counts first, deletes only with go:true
    const c = await row(); const J = async (q) => { const r = await sb(q); return r.ok ? r.json() : [`${r.status} ${(await r.text()).slice(0, 120)}`]; };
    const out = { client: c && [c.business_name, c.client_slug, c.twilio_number, c.payment_external_id ? 'HAS STRIPE ID' : 'no stripe id'] };
    const me = (await J('clients?client_slug=eq.aileadintel&select=forwarding_number&limit=1'))[0];
    const d10 = String(me.forwarding_number).replace(/\D/g, '').slice(-10);
    const leads = await J('leads?business_name=eq.Young%20Test%20Plumbing&select=id,source,phone'); out.leads = leads.map((l) => [l.source, String(l.phone || '').replace(/\D/g, '').slice(-10) === d10]);
    const calls = c ? await J(`calls?client_uuid=eq.${c.id}&select=id`) : []; out.calls = calls.length;
    const onb = c?.onboarding_id ? await J(`client_onboarding?id=eq.${c.onboarding_id}&select=id,business_name`) : []; out.onboarding = onb.map((o) => o.business_name || o);
    const pool = c ? await J(`phone_pool?client_id=eq.${c.id}&select=*`) : []; out.pool = pool.map((x) => [x.phone_number, Object.keys(x)]);
    const base = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
    const ah = { apikey: key, Authorization: `Bearer ${key}` };
    const us = await (await fetch(`${base}/auth/v1/admin/users?per_page=1000`, { headers: ah })).json();
    const users = (us.users || []).filter((u) => /\+ailtest@/.test(u.email || '')); out.logins = users.length;
    const sid = String(c?.payment_external_id || ''); out.stripe = { id: sid.slice(0, 8) };
    if (sid) {
      const sh = { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` };
      const path = sid.startsWith('cs_') ? `checkout/sessions/${sid}` : sid.startsWith('sub_') ? `subscriptions/${sid}` : sid.startsWith('cus_') ? `subscriptions?customer=${sid}` : '';
      if (path) { const j = await (await fetch(`https://api.stripe.com/v1/${path}`, { headers: sh })).json(); Object.assign(out.stripe, { status: j.status, paid: j.payment_status, sub: j.subscription, n: j.data?.length, err: j.error?.message }); }
    }
    if (b.go !== true) return res.status(200).json(out);
    const del = async (q) => { const r = await sb(q, { method: 'DELETE' }); return r.ok ? 'ok' : `${r.status} ${(await r.text()).slice(0, 160)}`; };
    const done = {};
    const nums = await V('/phone-number?limit=100'); const n = c && nums.find((x) => x.number === c.twilio_number);
    if (n) done.number = (await V(`/phone-number/${n.id}`, { method: 'DELETE' })).id ? 'removed from Vapi' : 'failed';
    if (c?.vapi_assistant_id) done.assistant = (await V(`/assistant/${c.vapi_assistant_id}`, { method: 'DELETE' })).id || 'failed';
    if (c) {
      const r = await sb(`phone_pool?client_id=eq.${c.id}`, { method: 'PATCH', body: JSON.stringify({ client_id: null, assigned_at: null, vapi_phone_number_id: null }) }); done.pool = r.status;
      done.calls = await del(`calls?client_uuid=eq.${c.id}`); done.client = await del(`clients?id=eq.${c.id}&client_slug=eq.${SLUG}`);
      if (onb.length) done.onboarding = await del(`client_onboarding?id=eq.${c.onboarding_id}`);
    }
    done.leads = await del('leads?business_name=eq.Young%20Test%20Plumbing');
    done.logins = await Promise.all(users.map(async (u) => (await fetch(`${base}/auth/v1/admin/users/${u.id}`, { method: 'DELETE', headers: ah })).status));
    return res.status(200).json({ before: out, done });
  }
  if (b.action === 'riley') {
    const id = 'd3795850-74fc-43b8-ae04-d55ed8ecc315';
    const j = b.patch ? await V(`/assistant/${id}`, { method: 'PATCH', body: JSON.stringify(b.patch) }) : await V(`/assistant/${id}`);
    return res.status(200).json(j);
  }
  if (b.action === 'metrics') {
    const c = await row(); const l = await V(`/call?assistantId=${c.vapi_assistant_id}&limit=${b.n || 1}`);
    return res.status(200).json(l.map((x) => ({ at: x.createdAt, ended: x.endedReason, transcript: x.artifact?.transcript, perf: x.artifact?.performanceMetrics, cost: x.cost, costs: (x.costs || []).map((k) => [k.type, k.cost, k.minutes, k.voice?.voiceId]) })));
  }
  if (b.action === 'rec') {
    const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: tok } = process.env; const auth = { Authorization: 'Basic ' + Buffer.from(`${sid}:${tok}`).toString('base64') };
    const j = await (await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls/${encodeURIComponent(b.sid)}/Recordings.json`, { headers: auth })).json();
    const r = (j.recordings || [])[0]; if (!r) return res.status(200).json({ none: true });
    const a = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Recordings/${r.sid}.wav?RequestedChannels=2`, { headers: auth });
    return res.status(200).json({ status: r.status, wav: Buffer.from(await a.arrayBuffer()).toString('base64') });
  }
  return res.status(400).json({ error: 'unknown action' });
}
