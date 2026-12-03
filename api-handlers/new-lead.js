// api-handlers/new-lead.js — instant Facebook lead follow-up (see lib/fb-lead.js).
//
// POST ?action=intake  Google Apps Script on the leads sheet sends each new row.
//                      Auth = Google-signed identity token of the sheet owner, so
//                      there is no shared secret to store or leak.
// GET  ?action=start   /start page: the lead's own details (signed link)
// POST ?action=find    /start page: they typed their cell, so find the form they just sent
// POST ?action=name    /start page: save their business name so the demo line answers as them
// GET  ?action=owner   /lead page: Andrew's one-tap text / call (signed link)

import { rateLimit, getClientIp } from '../lib/rate-limit.js';
import { parseNotifyTo } from '../lib/notify-to.js';
import { sb, signSlug } from '../lib/calendar-booking.js';
import { tradeKey } from '../lib/quick-setup.js';
import { processLead, getLead, okStart, okPhone, findByPhone, maskEmail, okOwner, ownerText, stopEmails, startUrl, firstName, toE164 } from '../lib/fb-lead.js';

// Only tokens minted by our own Apps Script project count. Empty = intake closed.
const INTAKE_AUD = process.env.LEAD_INTAKE_AUD || '';

async function verifiedSheetOwner(req) {
  const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!tok || tok.length > 4000) return { ok: false, why: 'no token' };
  const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(tok)}`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || String(j.email_verified) !== 'true') return { ok: false, why: 'bad token' };
  const allowed = parseNotifyTo(`${process.env.NOTIFY_EMAIL || ''},${process.env.LEAD_INTAKE_EMAILS || ''}`).to.map((e) => e.toLowerCase());
  if (!allowed.includes(String(j.email || '').toLowerCase())) return { ok: false, why: 'wrong account' };
  // The right person but an unpinned project: hand back the id so it can be pinned.
  if (!INTAKE_AUD || j.aud !== INTAKE_AUD) return { ok: false, why: 'project not pinned', aud: j.aud };
  return { ok: true };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const action = String(req.query.action || '');
  const limit = rateLimit(`new-lead:${action}:${getClientIp(req)}`, action === 'intake' || action === 'find' ? 60 : 30, 600);
  if (!limit.ok) return res.status(429).json({ error: 'Too many requests' });
  try {
    if (action === 'intake' && req.method === 'POST') {
      const who = await verifiedSheetOwner(req);
      if (!who.ok) return res.status(401).json({ error: who.why, ...(who.aud ? { aud: who.aud } : {}) });
      const b = req.body || {};
      const out = await processLead(b, { test: b.test === true });
      return res.status(out.ok ? 200 : out.retry ? 503 : 422).json(out);
    }
    if (action === 'find' && req.method === 'POST') {
      const phone = toE164(req.body?.phone);
      if (!phone) return res.status(400).json({ error: 'phone required' });
      // The page asks again every few seconds for ONE number while the form comes in.
      // Trying lots of different numbers is someone fishing.
      const ip = getClientIp(req);
      if (rateLimit(`find-one:${ip}:${phone}`, 1e6, 3600).count === 1 && !rateLimit(`find-new:${ip}`, 5, 3600).ok) return res.status(429).json({ error: 'Too many requests' });
      const lead = await findByPhone(phone);
      if (!lead) return res.status(200).json({ found: false });
      return res.status(200).json({ found: true, l: lead.id, s: signSlug(lead.id, 'leadphone'), name: firstName(lead.contact_name), business: lead.business_name || '' });
    }
    const id = String(req.query.l || ''), s = String(req.query.s || '');
    if (action === 'stop') {
      // Opening the link only shows a button: mail scanners open links by themselves.
      if (!okStart(id, s)) return res.status(403).send('This link is not right. Reply to the email and I will stop.');
      const done = req.method === 'POST' && await stopEmails(id);
      const say = done ? "Done. I won't email you again." : req.method === 'POST' ? "That didn't work. Reply \"stop\" to the email and I'll take care of it." : '';
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Emails | AI Lead Intel</title><body style="margin:0;background:#121217;color:#fff;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;text-align:center;padding:80px 20px"><h1 style="font-size:26px">${say || 'Stop emails from AI Lead Intel?'}</h1>${say ? '' : '<form method="post"><button style="background:#ff6a00;color:#111;font-weight:700;font-size:17px;border:0;border-radius:12px;padding:16px 28px">Yes, no more emails</button></form>'}</body>`);
    }
    if (action === 'start' && req.method === 'GET') {
      const full = okStart(id, s);
      if (!full && !okPhone(id, s)) return res.status(403).json({ error: 'bad link' });
      const lead = await getLead(id);
      if (!lead) return res.status(404).json({ error: 'not found' });
      return res.status(200).json({ full, name: firstName(lead.contact_name), business: lead.business_name || '', phone: lead.phone || '', email: full ? lead.email || '' : '', email_hint: full ? '' : maskEmail(lead.email), trade: tradeKey(lead.industry) });
    }
    if (action === 'name' && req.method === 'POST') {
      if (!okStart(id, s)) return res.status(403).json({ error: 'bad link' });
      const business = String(req.body?.business || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 80);
      const phone = toE164(req.body?.phone);
      if (!business || !phone) return res.status(400).json({ error: 'business and phone required' });
      const r = await sb(`leads?id=eq.${encodeURIComponent(id)}`, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ business_name: business, phone }) });
      const rows = r.ok ? await r.json() : [];
      return rows.length ? res.status(200).json({ ok: true }) : res.status(502).json({ error: 'could not save' });
    }
    if (action === 'owner' && req.method === 'GET') {
      if (!okOwner(id, s)) return res.status(403).json({ error: 'bad link' });
      const lead = await getLead(id);
      if (!lead) return res.status(404).json({ error: 'not found' });
      return res.status(200).json({ name: lead.contact_name || '', business: lead.business_name || '', phone: lead.phone || '', email: lead.email || '', notes: String(lead.notes || '').replace(/^fb:\S+( \| )?/, '').replace(/( \| )?rm:\S+/, ''), created_at: lead.created_at, text: ownerText(lead), start_url: startUrl(lead.id) });
    }
    return res.status(404).json({ error: 'Not found' });
  } catch (e) {
    console.error('[new-lead]', action, e.message);
    return res.status(500).json({ error: 'Something went wrong' });
  }
}
