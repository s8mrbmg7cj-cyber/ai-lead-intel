import { VOICES, TALK, CALL_MODEL, SOUND_PROMPT } from '../lib/voice.js';
import { rateLimit, getClientIp } from '../lib/rate-limit.js';
import { sendLeadCallAlert, sendSpokenCall } from '../lib/lead-call-alert.js';
import { sendOwnerText, textStatus, leadText } from '../lib/lead-text-alert.js';
import { requireAdmin } from '../lib/auth.js';
// api-handlers/demo-line.js — the INSTANT personal demo on the (906) line.
//
// How it works: the demo phone number in Vapi has no fixed assistant; instead
// Vapi POSTs an "assistant-request" here for every incoming call. We look up
// the caller's number in public.leads. If they filled out /free-demo (or any
// lead form), the AI answers AS THEIR BUSINESS — so the owner hears their own
// receptionist seconds after submitting. Anyone else gets the normal demo
// assistant (FALLBACK_ASSISTANT_ID), exactly like before.
//
// GET /api/demo-line?action=status  → shows how the Vapi number is set up (no changes)
// GET /api/demo-line?action=apply   → points the number at this endpoint (idempotent)
// GET /api/demo-line?action=revert  → puts the original fixed assistant back

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const VAPI_KEY = process.env.VAPI_PRIVATE_KEY || process.env.VAPI_API_KEY || '';
const VAPI_SECRET = process.env.VAPI_WEBHOOK_SECRET || '';
const NTFY_TOPIC = process.env.NTFY_TOPIC || '';
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || '';
const DEMO_NUMBER = '+19067622478';
const SELF_URL = 'https://www.aileadintel.com/api/demo-line';
// The assistant that answered the demo line before this existed (Riley).
const FALLBACK_ASSISTANT_ID = process.env.DEMO_FALLBACK_ASSISTANT_ID || 'd3795850-74fc-43b8-ae04-d55ed8ecc315';

const last10 = (n) => String(n || '').replace(/\D/g, '').slice(-10);

async function findLead(callerNumber) {
  const d = last10(callerNumber);
  if (d.length !== 10 || !SUPABASE_URL || !SUPABASE_KEY) return null;
  const url = `${SUPABASE_URL}/rest/v1/leads?phone=like.*${d}&business_name=not.is.null` +
    `&select=business_name,contact_name,industry,source,created_at&order=created_at.desc&limit=1`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 3000); // Vapi gives us ~7.5s total
  try {
    const r = await fetch(url, { headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` }, signal: ctl.signal });
    if (!r.ok) { console.log('[demo-line] lookup', r.status, await r.text()); return null; }
    const rows = await r.json();
    return rows[0] || null;
  } catch (e) { console.log('[demo-line] lookup error', e.message); return null; }
  finally { clearTimeout(t); }
}

function personalAssistant(lead) {
  const biz = String(lead.business_name).trim().slice(0, 80);
  const owner = String(lead.contact_name || '').trim().split(/\s+/)[0].slice(0, 30);
  const trade = lead.industry ? ` (${String(lead.industry).slice(0, 40)})` : '';
  const prompt = [
    `You are Riley, the AI receptionist for ${biz}${trade}, a local service business.`,
    `The person calling is most likely ${owner || 'the owner'}, the business owner, testing what their own AI receptionist sounds like.`,
    `Play the role for real: answer exactly as you would for a customer of ${biz}. Infer the trade from the business name.`,
    `Ask what they need, get their name, callback number, address or area, and how urgent it is — one short question at a time.`,
    `If they ask what you are or how this works: you're the AI receptionist AI Lead Intel built for ${biz}. You answer every call 24/7, capture the job details, and call the owner's phone with the lead instantly (plus an email). It's $79 a month with a 7-day free trial, and they can turn it on at aileadintel.com. It has a 30-day money-back guarantee: if it doesn't help them catch a job in their first 30 days, they just ask and get their $79 back.`,
    `Never invent specific prices, hours, or guarantees for ${biz}; say the owner will confirm those when they call back.`,
    `When you have their name, number, area and the problem, tell them you're passing this to the team right now and someone will call them back shortly, then wrap up the call.`,
  ].join('\n') + SOUND_PROMPT;
  const sys = { role: 'system', content: prompt };
  return {
    name: `Demo — ${biz}`.slice(0, 40),
    firstMessage: `Hi, thanks for calling ${biz}! This is Riley. What can we do for you today?`,
    model: CLAUDE_MODEL
      ? { provider: 'anthropic', model: CALL_MODEL, messages: [sys] }
      : { provider: 'openai', model: 'gpt-4o', messages: [sys] },
    voice: VOICES.warm_female,
    ...TALK,
    artifactPlan: { recordingEnabled: false, videoRecordingEnabled: false },
    maxDurationSeconds: 300,
    endCallFunctionEnabled: true,
    endCallMessage: 'Bye now!',
    serverMessages: [],
  };
}

function alert(title, body) {
  if (!NTFY_TOPIC) return Promise.resolve();
  return fetch(`https://ntfy.sh/${NTFY_TOPIC}`, {
    method: 'POST', headers: { Title: title, Priority: 'high', Tags: 'telephone_receiver,fire' }, body,
  }).catch(() => {});
}

async function vapi(path, opts = {}) {
  const r = await fetch(`https://api.vapi.ai${path}`, {
    ...opts, headers: { Authorization: `Bearer ${VAPI_KEY}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { ok: r.ok, status: r.status, json, text };
}

async function findDemoNumber() {
  const r = await vapi('/phone-number?limit=100');
  if (!r.ok) return { error: `vapi list ${r.status}: ${r.text.slice(0, 200)}` };
  const n = (r.json || []).find((p) => last10(p.number) === last10(DEMO_NUMBER));
  return n ? { n } : { error: 'demo number not found in Vapi' };
}

async function admin(req, res) {
  const action = String(req.query.action || 'status');
  // Andrew's own "new Facebook lead" phone alert. Admin cookie only; only ever
  // dials the AI Lead Intel owner's saved cell (slug aileadintel).
  if (action === 'ownerfblead') {
    if (!requireAdmin(req, res)) return;
    const rl2 = rateLimit('ownerfblead', 8, 3600);
    if (rl2 && rl2.ok === false) return res.status(429).json({ error: 'slow down' });
    const cr = await fetch(`${SUPABASE_URL}/rest/v1/clients?client_slug=eq.aileadintel&select=forwarding_number,alert_sms_number&limit=1`, { headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` } });
    const c = ((await cr.json().catch(() => [])) || [])[0] || {};
    const n = Math.max(1, Math.min(9, parseInt(req.query.n, 10) || 1));
    const message = `New AI Lead Intel lead from Facebook. You have ${n} new lead${n > 1 ? 's' : ''}. Open Meta Business Suite, Leads Center, and call them now while they're hot.`;
    const r = await sendSpokenCall({ to: c.forwarding_number || c.alert_sms_number, from: DEMO_NUMBER, message });
    return res.status(200).json({ ...r, to_last4: String(c.forwarding_number || c.alert_sms_number || '').replace(/\D/g, '').slice(-4) });
  }
  // Test text to Andrew's own saved cell (asked for 2026-12-02). Admin cookie only.
  if (action === 'textstatus') { if (!requireAdmin(req, res)) return; return res.status(200).json(await textStatus(String(req.query.sid || ''))); }
  if (action === 'texttest') {
    if (!requireAdmin(req, res)) return;
    const rl3 = rateLimit('texttest', 4, 3600);
    if (rl3 && rl3.ok === false) return res.status(429).json({ error: 'slow down' });
    const cr = await fetch(`${SUPABASE_URL}/rest/v1/clients?client_slug=eq.aileadintel&select=forwarding_number,alert_sms_number,twilio_number&limit=1`, { headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` } });
    const c = ((await cr.json().catch(() => [])) || [])[0] || {};
    const to = c.forwarding_number || c.alert_sms_number;
    const r = await sendOwnerText({ client: { ...c, alert_sms_number: to }, body: leadText({ businessName: 'Summit Roofing (test)', leadName: 'Sarah', callbackNumber: '8015550142', need: 'roof leaking after the storm, wants someone out this week' }) });
    return res.status(200).json({ ...r, to_last4: String(to || '').replace(/\D/g, '').slice(-4) });
  }
  if (!['status', 'selftest-result', 'callinfo', 'twiliorec'].includes(action)) {
    const rl = rateLimit('demo-line-admin:' + getClientIp(req), 6, 3600);
    if (rl && rl.ok === false) return res.status(429).json({ error: 'slow down' });
  }
  if (!VAPI_KEY) return res.status(500).json({ error: 'VAPI key missing' });
  const { n, error } = await findDemoNumber();
  if (error) return res.status(500).json({ error });
  const view = (p) => ({ id: p.id, number: p.number, assistantId: p.assistantId || null, server: p.server?.url || p.serverUrl || null, fallbackConfigured: !!FALLBACK_ASSISTANT_ID });
  if (action === 'status') return res.status(200).json(view(n));
  if (action === 'apply') {
    if (!FALLBACK_ASSISTANT_ID && n.assistantId) {
      return res.status(409).json({ error: 'Set DEMO_FALLBACK_ASSISTANT_ID first so other callers still reach Riley', current: view(n) });
    }
    const server = VAPI_SECRET ? { url: SELF_URL, secret: VAPI_SECRET } : { url: SELF_URL };
    const r = await vapi(`/phone-number/${n.id}`, { method: 'PATCH', body: JSON.stringify({ assistantId: null, server, smsEnabled: false }) });
    return res.status(r.ok ? 200 : 500).json(r.ok ? { applied: true, now: view(r.json) } : { error: r.text.slice(0, 400) });
  }
  if (action === 'validate') {
    // Ask Vapi to accept the exact personal-demo config, then delete it.
    const c = await vapi('/assistant', { method: 'POST', body: JSON.stringify(personalAssistant({ business_name: 'Validation Test Plumbing', contact_name: 'Test' })) });
    if (c.ok && c.json?.id) await vapi(`/assistant/${c.json.id}`, { method: 'DELETE' });
    return res.status(200).json({ vapiAccepted: c.ok, status: c.status, detail: c.ok ? 'ok' : c.text.slice(0, 400) });
  }
  if (action === 'selftest') {
    // Place a REAL call into the demo line from another of our Vapi numbers,
    // with a temporary lead row so the line should answer as "Selftest Plumbing".
    const list = await vapi('/phone-number?limit=100');
    const from = (list.json || []).find((p) => last10(p.number) !== last10(DEMO_NUMBER) && p.provider);
    if (!from) return res.status(500).json({ error: 'no second Vapi number to call from', numbers: (list.json || []).length });
    const ins = await fetch(`${SUPABASE_URL}/rest/v1/leads`, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ contact_name: 'Selftest', business_name: String(req.query.biz || 'Selftest Plumbing').slice(0, 60), phone: from.number, source: 'selftest', status: 'test' }),
    });
    if (!ins.ok) return res.status(500).json({ error: 'lead insert ' + ins.status + ' ' + (await ins.text()).slice(0, 200) });
    const c = await vapi('/call', { method: 'POST', body: JSON.stringify({
      phoneNumberId: from.id,
      customer: { number: DEMO_NUMBER },
      assistant: {
        name: 'Demo selftest caller',
        firstMessage: req.query.line ? String(req.query.line).slice(0, 300) : 'Hi, this is Sam, my kitchen sink pipe is leaking. My number is 555-0100 and I am in Springfield. Can someone come today?',
        firstMessageMode: 'assistant-waits-for-user',
        model: { provider: 'openai', model: 'gpt-4o-mini', messages: [{ role: 'system', content: (req.query.persona ? String(req.query.persona).slice(0, 400) : 'You are a customer calling a plumber about a leaking kitchen sink. Your name is Sam, number 555-0100, you live in Springfield.') + ' Answer each question in a few words. Never ask questions back. When they say the owner will contact you, just say okay thanks.' }] },
        voice: { provider: 'openai', voiceId: req.query.voice === 'f' ? 'shimmer' : 'alloy' },
        maxDurationSeconds: 150,
        artifactPlan: { recordingEnabled: req.query.rec === '1' },
        serverMessages: [],
      },
    }) });
    return res.status(c.ok ? 200 : 500).json(c.ok ? { started: true, callId: c.json?.id, from: from.number } : { error: c.text.slice(0, 400) });
  }
  if (action === 'selftest-result') {
    const id = String(req.query.id || '');
    const c = await vapi(`/call/${encodeURIComponent(id)}`);
    if (!c.ok) return res.status(500).json({ error: c.text.slice(0, 300) });
    // clean up the temporary lead once the call is over
    if (c.json?.status === 'ended') {
      await fetch(`${SUPABASE_URL}/rest/v1/leads?source=eq.selftest`, { method: 'DELETE', headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` } });
    }
    return res.status(200).json({ status: c.json?.status, endedReason: c.json?.endedReason, transcript: c.json?.transcript || c.json?.artifact?.transcript || null, recordingUrl: c.json?.artifact?.recordingUrl || c.json?.recordingUrl || null, stereoRecordingUrl: c.json?.artifact?.stereoRecordingUrl || c.json?.stereoRecordingUrl || null });
  }
  if (action === 'twiliotest' || action === 'twiliorec') {
    // Real PSTN call into the demo line placed by Twilio (not Vapi), recorded.
    const sid = process.env.TWILIO_ACCOUNT_SID || '', tok = process.env.TWILIO_AUTH_TOKEN || '';
    const auth = 'Basic ' + Buffer.from(`${sid}:${tok}`).toString('base64');
    let FROM = String(req.query.from || '');
    if (!FROM) {
      const pr = await fetch(`${SUPABASE_URL}/rest/v1/phone_pool?client_id=is.null&select=phone_number&limit=1`, { headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` } });
      FROM = ((await pr.json().catch(() => []))[0] || {}).phone_number || '';
    }
    if (action === 'twiliorec') {
      const csid = String(req.query.sid || '');
      const call = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls/${encodeURIComponent(csid)}.json`, { headers: { Authorization: auth } }).then((r) => r.json());
      const recs = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls/${encodeURIComponent(csid)}/Recordings.json`, { headers: { Authorization: auth } }).then((r) => r.json());
      const rec = (recs.recordings || [])[0];
      if (call.status === 'completed') {
        await fetch(`${SUPABASE_URL}/rest/v1/leads?source=eq.selftest`, { method: 'DELETE', headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` } });
      }
      if (req.query.mp3 === '1' && rec) {
        const a = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Recordings/${rec.sid}.mp3`, { headers: { Authorization: auth } });
        res.setHeader('Content-Type', 'audio/mpeg');
        return res.status(200).send(Buffer.from(await a.arrayBuffer()));
      }
      return res.status(200).json({ status: call.status, duration: call.duration, recording: rec ? { sid: rec.sid, duration: rec.duration, status: rec.status } : null });
    }
    const biz = String(req.query.biz || 'Selftest Plumbing').slice(0, 60);
    await fetch(`${SUPABASE_URL}/rest/v1/leads`, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ contact_name: 'Selftest', business_name: biz, phone: FROM, source: 'selftest', status: 'test' }),
    });
    const esc = (t) => String(t).replace(/[<>&"']/g, '');
    const lines = String(req.query.lines || "Hi, my furnace just stopped working and it's freezing in here. Can someone come out tonight?|It's Sarah, five five five, zero one four two.|Seven forty two Oak Street.|Okay, thank you so much.").split('|').slice(0, 6);
    const v = 'Polly.Joanna-Neural';
    const twiml = `<Response><Pause length="5"/>` + lines.map((l) => `<Say voice="${v}">${esc(l)}</Say><Pause length="7"/>`).join('') + `<Pause length="6"/><Hangup/></Response>`;
    const form = new URLSearchParams({ From: FROM, To: DEMO_NUMBER, Twiml: twiml, Record: 'true', RecordingChannels: 'dual' });
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json`, { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form });
    const j = await r.json().catch(() => ({}));
    return res.status(r.ok ? 200 : 500).json(r.ok ? { started: true, sid: j.sid, from: FROM } : { error: j.message || r.status, from: FROM });
  }
  if (action === 'alertcalltest') {
    // Fires the real owner lead-alert CALL for one client, with a sample lead.
    // Only ever dials that client's own saved owner number. Rate-limited above.
    const slug = String(req.query.slug || '');
    if (!slug) return res.status(400).json({ error: 'slug required' });
    const cr = await fetch(`${SUPABASE_URL}/rest/v1/clients?client_slug=eq.${encodeURIComponent(slug)}&select=business_name,forwarding_number,alert_sms_number,twilio_number&limit=1`, { headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` } });
    const c = ((await cr.json().catch(() => [])) || [])[0];
    if (!c) return res.status(404).json({ error: 'no client' });
    if (!c.twilio_number) c.twilio_number = DEMO_NUMBER;
    const r = await sendLeadCallAlert({ client: c, leadName: 'Sarah (test)', callbackNumber: '8015550142', need: 'Furnace stopped working, wants someone out tonight.', hot: true });
    return res.status(200).json({ ...r, to_last4: String(c.forwarding_number || c.alert_sms_number || '').replace(/\D/g, '').slice(-4) });
  }
  if (action === 'callinfo') {
    const id = String(req.query.id || '');
    const c = await vapi(`/call/${encodeURIComponent(id)}`);
    const j = c.json || {};
    if (req.query.cancel === '1' && j.status === 'queued') {
      const d = await vapi(`/call/${encodeURIComponent(id)}`, { method: 'DELETE' });
      return res.status(200).json({ cancelled: d.ok, status: d.status });
    }
    return res.status(200).json({ status: j.status, type: j.type, endedReason: j.endedReason, createdAt: j.createdAt, phoneCallProviderId: j.phoneCallProviderId || null, costs: j.cost, monitor: !!j.monitor, keys: Object.keys(j) });
  }
  if (action === 'revert') {
    if (!FALLBACK_ASSISTANT_ID) return res.status(409).json({ error: 'no fallback id' });
    const r = await vapi(`/phone-number/${n.id}`, { method: 'PATCH', body: JSON.stringify({ assistantId: FALLBACK_ASSISTANT_ID }) });
    return res.status(r.ok ? 200 : 500).json(r.ok ? { reverted: true, now: view(r.json) } : { error: r.text.slice(0, 400) });
  }
  return res.status(400).json({ error: 'unknown action' });
}

export default async function handler(req, res) {
  if (req.method === 'GET') return admin(req, res);
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  if (VAPI_SECRET && req.headers['x-vapi-secret'] && req.headers['x-vapi-secret'] !== VAPI_SECRET) {
    return res.status(401).json({ error: 'bad secret' });
  }
  const msg = (req.body && req.body.message) || {};
  if (msg.type !== 'assistant-request') return res.status(200).json({ ok: true });

  const caller = msg.call?.customer?.number || msg.customer?.number || '';
  const lead = await findLead(caller);
  if (lead) {
    console.log('[demo-line] personal demo for', lead.business_name);
    await alert(`🔥 ${lead.business_name} is calling the demo line NOW`,
      `${lead.contact_name || 'Lead'} is hearing their own AI receptionist right now.\nCaller: ${caller}\nCall them back right after — they're hot.`);
    return res.status(200).json({ assistant: personalAssistant(lead) });
  }
  if (FALLBACK_ASSISTANT_ID) return res.status(200).json({ assistantId: FALLBACK_ASSISTANT_ID });
  return res.status(200).json({ assistant: personalAssistant({ business_name: 'AI Lead Intel', contact_name: '' }) });
}
