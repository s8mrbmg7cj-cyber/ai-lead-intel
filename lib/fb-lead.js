// lib/fb-lead.js — instant follow-up for every Facebook form lead (2026-12-01).
//
// One new lead →  1. saved in public.leads (so the demo line answers as THEIR shop)
//                 2. the lead gets an email with their own /start link (if they gave an email)
//                 3. Andrew's cell rings with their name + number (7am–10pm MT)
//                 4. Andrew gets an email with one-tap "Text them" / "Call them"
//                 5. one reminder email ~3 hours later, taken back if they sign up or opt out
//
// No automatic SMS to the lead: our A2P campaign is still in review and covers
// owner alerts only. Andrew texts from his own phone with the pre-written text.
//
// Links carry lead id + HMAC, never the person's details.

import { GUARANTEE, GUARANTEE_TITLE } from './guarantee.js';
import { signSlug, verifySlug, sb, PUBLIC_BASE_URL } from './calendar-booking.js';
import { sendSpokenCall } from './lead-call-alert.js';
import { parseNotifyTo } from './notify-to.js';
import { TRADES, tradeKey } from './quick-setup.js';

export const DEMO_NUMBER = '+19067622478';
const EMAIL = /^[^\s@,<>]+@[^\s@,<>]+\.[A-Za-z]{2,}$/;

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, n);
// Meta sends form choices as "6_or_more" or "not_sure".
export const missedWords = (s) => { const t = clean(s, 40).replace(/_/g, ' '); return /not sure/i.test(t) ? '' : t; };
export const firstName = (s) => clean(s, 60).split(/\s+/)[0] || '';

export function toE164(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d[0] === '1') return `+${d}`;
  return '';
}
const pretty = (e) => { const d = String(e).replace(/\D/g, '').slice(-10); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(e || ''); };

export const startUrl = (id) => `${PUBLIC_BASE_URL}/start?l=${encodeURIComponent(id)}&s=${signSlug(id, 'lead')}`;
export const ownerUrl = (id) => `${PUBLIC_BASE_URL}/lead?l=${encodeURIComponent(id)}&s=${signSlug(id, 'leadowner')}`;
export const stopUrl = (id) => `${PUBLIC_BASE_URL}/api/new-lead?action=stop&l=${encodeURIComponent(id)}&s=${signSlug(id, 'lead')}`;
export const okStart = (id, s) => verifySlug(id, s, 'lead');
// Someone who only typed their cell on /start (Meta can't pass form answers to a
// button link). Weaker than the emailed link: it never shows the email address and
// can't change the lead. Only works for a form sent in the last day.
export const okPhone = (id, s) => verifySlug(id, s, 'leadphone');
export const maskEmail = (e) => { const [a, b] = String(e || '').split('@'); return a && b ? `${a[0]}•••@${b}` : ''; };
export async function findByPhone(phone) {
  const since = new Date(Date.now() - 24 * 3600e3).toISOString();
  const r = await sb(`leads?source=eq.facebook&phone=eq.${encodeURIComponent(phone)}&created_at=gte.${since}&select=id,contact_name,business_name,phone,email,industry&order=created_at.desc&limit=1`);
  if (!r.ok) throw new Error(`find ${r.status}`);
  return (await r.json())[0] || null;
}
export const okOwner = (id, s) => verifySlug(id, s, 'leadowner');

export async function getLead(id) {
  if (!/^[0-9a-zA-Z-]{1,64}$/.test(String(id || ''))) return null;
  const r = await sb(`leads?id=eq.${encodeURIComponent(id)}&select=id,contact_name,business_name,phone,email,industry,notes,source,created_at&limit=1`);
  if (!r.ok) return null;
  return (await r.json())[0] || null;
}

async function resendSend(msg) {
  if (!process.env.RESEND_API_KEY) return { ok: false, error: 'no resend key' };
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(msg),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) console.error('[fb-lead] resend', r.status, j.message || '');
    return r.ok ? { ok: true, id: j.id } : { ok: false, error: j.message || String(r.status) };
  } catch (e) { return { ok: false, error: e.message }; }
}

export function leadEmail(lead, replyTo) {
  const hi = firstName(lead.contact_name);
  const url = startUrl(lead.id);
  const addr = process.env.BUSINESS_POSTAL_ADDRESS || '';
  // The demo line knows them by their number, so with a name and a phone on file
  // there is nothing left to type.
  const made = !!(lead.business_name && lead.phone), biz = clean(lead.business_name, 80);
  const steps = made ? ['Open the link.', 'Tap "Hear my AI now".', `It answers as ${biz}. Act like a customer.`] : ['Type your business name.', 'Tap the call button.', 'Hear it answer as your business.'];
  const lead1 = made ? `I set up an AI receptionist for ${biz}.` : 'You asked about an AI receptionist for your business.';
  const text = `Hi${hi ? ' ' + hi : ''},

${lead1} It's ready to try right now:

${url}

${steps.map((x, i) => `${i + 1}. ${x}`).join('\n')}

Like it? Tap "Start my free week" on the same page. You pay $0 today. It's $79/mo after 7 days, cancel anytime.

${GUARANTEE_TITLE}: ${GUARANTEE}

Questions? Just reply to this email.

Andrew
AI Lead Intel
${addr ? addr + '\n' : ''}
You're getting this because you filled out our Facebook form. If you don't finish, I'll send one reminder. No more emails: ${stopUrl(lead.id)}`;
  const html = `<div style="background:#f4f4f6;padding:24px 12px;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1b1b22">
<div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:28px 24px">
<p style="margin:0 0 14px;font-size:16px">Hi${hi ? ' ' + esc(hi) : ''},</p>
<p style="margin:0 0 20px;font-size:16px;line-height:1.5">${esc(lead1)} <b>It's ready to try right now.</b></p>
<a href="${esc(url)}" style="display:block;background:#ff6a00;color:#fff;text-decoration:none;font-weight:700;font-size:17px;text-align:center;padding:16px;border-radius:12px">Hear my AI answer</a>
<p style="margin:20px 0 0;font-size:15px;line-height:1.7">${steps.map((x, i) => `${i + 1}. ${esc(x)}`).join('<br>')}</p>
<p style="margin:18px 0 0;font-size:15px;line-height:1.5">Like it? Tap <b>Start my free week</b> on the same page. You pay $0 today. It's $79/mo after 7 days, cancel anytime.</p>
<p style="margin:18px 0 0;font-size:15px;line-height:1.5"><b>${GUARANTEE_TITLE}.</b> ${GUARANTEE}</p>
<p style="margin:18px 0 0;font-size:15px;line-height:1.5">Questions? Just reply to this email.</p>
<p style="margin:18px 0 0;font-size:15px">Andrew<br>AI Lead Intel</p>
</div>
<p style="max-width:480px;margin:14px auto 0;font-size:12px;line-height:1.5;color:#77777f;text-align:center">${addr ? esc(addr) + '<br>' : ''}You're getting this because you filled out our Facebook form. If you don't finish, I'll send one reminder. <a href="${esc(stopUrl(lead.id))}" style="color:#77777f">No more emails</a></p></div>`;
  return { from: 'Andrew at AI Lead Intel <hello@aileadintel.com>', to: lead.email, ...(replyTo ? { reply_to: replyTo } : {}), subject: made ? `${biz}: your AI receptionist is ready to try` : 'Your AI receptionist is ready to try', text, html };
}

export function ownerText(lead) {
  const hi = firstName(lead.contact_name);
  const made = lead.business_name && lead.phone;
  if (lead.source === SITE) return `Hey, it's Andrew from AI Lead Intel. You started your free week on our site. Want me to help you finish? It takes about a minute, and you pay $0 today:\n${freeUrl(lead)}`;
  return `Hey${hi ? ' ' + hi : ''}, it's Andrew from AI Lead Intel. You asked about an AI receptionist on Facebook. ${made ? `I set one up for ${clean(lead.business_name, 80)}. Tap this and hear it answer:` : 'Yours is ready to try. Type your business name, tap call, and hear it answer as your shop:'}\n${startUrl(lead.id)}\nIf you like it, tap Start my free week on that page. $0 today, 7 days free.`;
}

// Someone typed their cell and email on the ad page (/free) and is on their way to the
// card page. Saved first, so anyone who stops at the card can still be called.
const SITE = 'website_ad';
// The two taps on /free. Only the choices on the page count.
export function leadAnswers(calls, job) {
  const c = { 1: '1-2', 3: '3-5', 6: '6-10', 10: '10+' }[calls], j = Number(job);
  return [c && `Misses ${c} calls a week`, Number.isInteger(j) && j >= 50 && j <= 20000 && `Usual job about $${j.toLocaleString('en-US')}`].filter(Boolean).join(', ');
}
export async function processSiteLead({ phone, email, trade, calls, job }) {
  const p = toE164(phone), said = leadAnswers(calls, job), test = /@aileadintel\.com$/i.test(email || '');
  if (!p) return { ok: false, error: 'no phone' };
  // Going back and tapping again is the same person, not a new lead.
  const since = new Date(Date.now() - 24 * 3600e3).toISOString();
  const dup = await sb(`leads?source=eq.${SITE}&phone=eq.${encodeURIComponent(p)}&created_at=gte.${since}&select=id&limit=1`);
  const seen = dup.ok ? (await dup.json())[0] : null;
  if (seen) return { ok: true, duplicate: true, id: seen.id };
  const ins = await sb('leads', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify({
    phone: p, email: email || null, industry: TRADES[trade] || null, source: SITE, status: test ? 'test' : 'new', notes: `From the ad page, sent to the card page${said ? ' | ' + said : ''}${test ? ' | TEST' : ''}` }) });
  if (!ins.ok) throw new Error(`save ${ins.status} ${(await ins.text()).slice(0, 160)}`);
  const row = (await ins.json())[0], to = parseNotifyTo(process.env.NOTIFY_EMAIL || '').to;
  const [alert, call, remind] = await Promise.all([
    to.length ? resendSend({
      from: 'AI Lead Intel <hello@aileadintel.com>', to, subject: `${test ? '[TEST] ' : ''}Free week started: ${pretty(p)}. At the card page now`,
      html: `<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:460px;color:#1b1b22">
<h2 style="margin:0 0 12px">Someone is at the card page</h2>
<p style="font-size:16px;line-height:1.7;margin:0 0 14px"><b>${esc(pretty(p))}</b><br>${esc(email)}<br>${esc(TRADES[trade] || 'Trade not known yet')}${said ? '<br>' + esc(said) : ''}</p>
<p style="font-size:16px;line-height:1.5;margin:0 0 18px">If they finish, you get a "New client live" email. <b>Nothing after 10 minutes? They stopped at the card. Call them.</b></p>
<a href="${esc(ownerUrl(row.id))}" style="display:block;background:#ff6a00;color:#fff;text-decoration:none;font-weight:700;font-size:17px;text-align:center;padding:16px;border-radius:12px">Text or call them</a></div>`,
    }) : { ok: false, error: 'NOTIFY_EMAIL missing' },
    test ? { ok: false, skipped: 'test' } : ringOwner(row, '', 'Someone from your ad just started their free week. They are at the card page now. Give them ten minutes. If you do not get a new client email, call them.'),
    scheduleFinish(row, to[0], test),
  ]);
  console.log('[site-lead]', row.id, 'alert', alert.ok, 'call', call.ok || call.skipped || call.error, 'reminder', remind);
  return { ok: true, id: row.id };
}

// One email, 25 minutes later, if they never finished the card page. Resend holds it, and
// siteLeadPaid() takes it back the moment they pay.
export const freeUrl = (lead) => `${PUBLIC_BASE_URL}/free?l=${encodeURIComponent(lead.id)}&s=${signSlug(lead.id, 'lead')}${['roofing', 'plumbing'].includes(tradeKey(lead.industry)) ? `&t=${tradeKey(lead.industry)}` : ''}`;
export function finishEmail(lead, replyTo) {
  const fb = lead.source === 'facebook', addr = process.env.BUSINESS_POSTAL_ADDRESS || '';
  const url = fb ? startUrl(lead.id) : freeUrl(lead), hi = fb ? firstName(lead.contact_name) : '', biz = fb ? clean(lead.business_name, 80) : '';
  const intro = fb ? `You filled out our Facebook form, but your free week${biz ? ` for ${biz}` : ''} isn't on yet.` : "You started your free week of AI Lead Intel but didn't get to finish. You weren't charged.";
  const why = fb ? "You're getting this because you filled out our Facebook form. This is the only reminder. Already signed up? Ignore this." : "You're getting this because you typed your email on aileadintel.com. This is the only reminder. Reply \"stop\" and I won't email you again.";
  const text = `Hi${hi ? ' ' + hi : ''},

${intro}

Finish here. It takes about a minute, and you pay $0 today:
${url}

Your AI answers the calls you miss, gets the job details, then calls and emails you. It's $79 a month after 7 days. Cancel before then and pay nothing.

${GUARANTEE_TITLE}: ${GUARANTEE}

Want help setting it up? Reply to this email and I'll do it with you.

Andrew
AI Lead Intel
${addr ? addr + '\n' : ''}
${why}${fb ? `
No more emails: ${stopUrl(lead.id)}` : ''}`;
  const p = 'margin:0 0 18px;font-size:16px;line-height:1.5';
  const html = `<div style="background:#f4f4f6;padding:24px 12px;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1b1b22">
<div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:28px 24px">
<p style="${p}">Hi${hi ? ' ' + esc(hi) : ''},</p>
<p style="${p}">${esc(intro)}</p>
<a href="${esc(url)}" style="display:block;background:#ff6a00;color:#fff;text-decoration:none;font-weight:700;font-size:17px;text-align:center;padding:16px;border-radius:12px">Finish my free week</a>
<p style="${p};margin-top:18px">It takes about a minute, and you pay <b>$0 today</b>.</p>
<p style="${p}">Your AI answers the calls you miss, gets the job details, then calls and emails you. It's $79 a month after 7 days. Cancel before then and pay nothing.</p>
<p style="${p}"><b>${GUARANTEE_TITLE}.</b> ${GUARANTEE}</p>
<p style="${p}">Want help setting it up? Reply to this email and I'll do it with you.</p>
<p style="margin:0;font-size:16px">Andrew<br>AI Lead Intel</p>
</div>
<p style="max-width:480px;margin:14px auto 0;font-size:12px;line-height:1.5;color:#77777f;text-align:center">${addr ? esc(addr) + '<br>' : ''}${esc(why)}${fb ? ` <a href="${esc(stopUrl(lead.id))}" style="color:#77777f">No more emails</a>` : ''}</p></div>`;
  return { from: 'Andrew at AI Lead Intel <hello@aileadintel.com>', to: lead.email, ...(replyTo ? { reply_to: replyTo } : {}), subject: 'Finish your free week, $0 today', text, html };
}
async function cancelEmail(id) {
  // Resend answers 404 for a moment after an email is scheduled, so try a few times.
  let why = '';
  for (let i = 0; i < 4; i++) {
    if (i) await new Promise((r) => setTimeout(r, 1500));
    try {
      const r = await fetch(`https://api.resend.com/emails/${encodeURIComponent(id)}/cancel`, { method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` } });
      if (r.ok) return true;
      why = `${r.status} ${(await r.text()).replace(/["{}\s]+/g, ' ')}`.slice(0, 200);
      if (r.status !== 404 && r.status !== 429 && r.status < 500) break;
    } catch (e) { why = e.message; }
  }
  console.error('[site-lead] could not cancel reminder:', why);
  return false;
}
// Form leads just got an email with the same link, so their reminder waits 3 hours, and
// one that would land outside 8am-7pm Mountain waits for the next 8am.
export function reminderAt(source, now = Date.now()) {
  if (source !== 'facebook') return new Date(now + 25 * 60e3);
  const hour = (t) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Denver', hour: 'numeric', hourCycle: 'h23' }).format(t));
  let t = now + 3 * 3600e3;
  if (hour(t) >= 8 && hour(t) < 19) return new Date(t);
  t = Math.ceil(t / 3600e3) * 3600e3;
  while (hour(t) !== 8) t += 3600e3;
  return new Date(t);
}
async function scheduleFinish(row, replyTo, test) {
  if (!row.email) return false;
  // "This is the only reminder" has to stay true if they come back another day.
  const old = await sb(`leads?source=in.(${SITE},facebook)&email=eq.${encodeURIComponent(row.email)}&id=neq.${row.id}&select=id&limit=1`);
  if (!test && (!old.ok || (await old.json()).length)) return 'already reminded once';
  const m = await resendSend({ ...finishEmail(row, replyTo), scheduled_at: reminderAt(row.source).toISOString() });
  if (!m.ok || !m.id) return false;
  if (test) return `scheduled, taken back: ${await cancelEmail(m.id)}`; // test addresses never get mail
  const r = await sb(`leads?id=eq.${row.id}`, { method: 'PATCH', body: JSON.stringify({ notes: `${row.notes} | rm:${m.id}` }) });
  if (!r.ok) { await cancelEmail(m.id); return false; } // couldn't take it back later, so don't send it
  return true;
}
// They finished the card page: take the reminder back. Safe to call twice.
export async function siteLeadPaid(client) {
  try {
    const p = toE164(client?.forwarding_number), em = String(client?.notify_email || '').trim().toLowerCase();
    const since = new Date(Date.now() - 48 * 3600e3).toISOString(); // a form lead's reminder can wait overnight
    const seen = new Set();
    for (const q of [p && `phone=eq.${encodeURIComponent(p)}`, em && `email=eq.${encodeURIComponent(em)}`].filter(Boolean)) {
      const r = await sb(`leads?source=in.(${SITE},facebook)&${q}&created_at=gte.${since}&select=id,notes,source`);
      for (const l of r.ok ? await r.json() : []) {
        const id = (String(l.notes || '').match(/rm:([0-9a-f-]{20,})/) || [])[1];
        if (!id || seen.has(id)) continue;
        seen.add(id);
        await cancelEmail(id);
        await sb(`leads?id=eq.${l.id}`, { method: 'PATCH', body: JSON.stringify({ notes: l.source === 'facebook' ? dropReminder(l.notes, 'STARTED THEIR FREE WEEK') : 'From the ad page | STARTED THEIR FREE WEEK' }) });
      }
    }
  } catch (e) { console.error('[site-lead] paid', e.message); }
}
// Keeps the "fb:" id at the front: that is how the same form is never handled twice.
export const dropReminder = (notes, say) => `${String(notes || '').replace(/( \| )?rm:\S+/, '')} | ${say}`;
// "No more emails" link.
export async function stopEmails(id) {
  const lead = await getLead(id);
  if (!lead) return false;
  const rm = (String(lead.notes || '').match(/rm:([0-9a-f-]{20,})/) || [])[1];
  if (!rm) return true; // nothing waiting
  const gone = await cancelEmail(rm);
  if (gone) await sb(`leads?id=eq.${encodeURIComponent(lead.id)}`, { method: 'PATCH', body: JSON.stringify({ notes: dropReminder(lead.notes, 'ASKED FOR NO MORE EMAILS') }) });
  return gone;
}

function ownerAwake(now = new Date()) {
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Denver', hour: 'numeric', hourCycle: 'h23' }).format(now));
  return h >= 7 && h < 22;
}

// Returns { ok, duplicate?, id, email, call, alert }. Never sends twice for one lead.
export async function processLead(raw, { test = false } = {}) {
  const lead = {
    fb_id: clean(raw.lead_id, 60).replace(/[^0-9A-Za-z]/g, ''),
    name: clean(raw.name, 80), phone: toE164(raw.phone),
    email: EMAIL.test(clean(raw.email, 160)) ? clean(raw.email, 160).toLowerCase() : '',
    business: clean(raw.business_name, 80), missed: missedWords(raw.missed_calls), website: clean(raw.website, 120), trade: tradeKey(clean(raw.trade, 60)),
  };
  if (!lead.phone && !lead.email) return { ok: false, error: 'no phone or email' };

  const key = lead.fb_id ? `notes=like.fb:${lead.fb_id}*` : (lead.phone ? `phone=eq.${encodeURIComponent(lead.phone)}` : `email=eq.${encodeURIComponent(lead.email)}`);
  const dup = await sb(`leads?source=eq.facebook&${key}&select=id&limit=1`);
  if (!dup.ok) return { ok: false, error: `lookup ${dup.status}`, retry: true };
  const seen = (await dup.json())[0];
  if (seen) return { ok: true, duplicate: true, id: seen.id };

  const notes = [`fb:${lead.fb_id || 'none'}`, lead.missed && `misses ${lead.missed} calls a week`, lead.website && `website: ${lead.website}`, test && 'TEST'].filter(Boolean).join(' | ');
  const ins = await sb('leads', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify({
    contact_name: lead.name || null, phone: lead.phone || null, email: lead.email || null, business_name: lead.business || null, industry: lead.trade ? (lead.trade === 'other' ? clean(raw.trade, 40) : TRADES[lead.trade]) : null, source: 'facebook', status: 'new', notes }) });
  if (!ins.ok) return { ok: false, error: `save ${ins.status} ${(await ins.text()).slice(0, 160)}`, retry: true };
  const row = (await ins.json())[0];

  const owner = parseNotifyTo(process.env.NOTIFY_EMAIL || '').to;
  const jobs = {
    email: row.email ? resendSend(leadEmail(row, owner[0])) : Promise.resolve({ ok: false, skipped: 'no email on form' }),
    alert: alertOwner(row, owner, test),
    call: test || /@aileadintel\.com$/i.test(row.email || '') ? Promise.resolve({ ok: false, skipped: 'test' }) : ringOwner(row, lead.missed),
  };
  const out = { ok: true, id: row.id };
  for (const k of Object.keys(jobs)) out[k] = await jobs[k];
  out.reminder = await scheduleFinish(row, owner[0], test || /@aileadintel\.com$/i.test(row.email || '')).catch((e) => `failed: ${e.message}`);
  console.log('[fb-lead]', row.id, 'email', out.email.ok, 'alert', out.alert.ok, 'call', out.call.ok || out.call.skipped || out.call.error, 'reminder', out.reminder);
  return out;
}

function alertOwner(row, to, test) {
  if (!to.length) return Promise.resolve({ ok: false, error: 'NOTIFY_EMAIL missing' });
  const n = row.contact_name || 'Someone';
  return resendSend({
    from: 'AI Lead Intel <hello@aileadintel.com>', to, subject: `${test ? '[TEST] ' : ''}New lead: ${clean(n, 60)}. Text them now`,
    html: `<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:460px;color:#1b1b22">
<h2 style="margin:0 0 12px">New Facebook lead</h2>
<p style="font-size:16px;line-height:1.7;margin:0 0 18px"><b>${esc(n)}</b><br>${esc(pretty(row.phone)) || 'No phone'}<br>${esc(row.email) || 'No email'}<br>${esc(String(row.notes || '').replace(/^fb:\S+( \| )?/, ''))}</p>
<a href="${esc(ownerUrl(row.id))}" style="display:block;background:#ff6a00;color:#fff;text-decoration:none;font-weight:700;font-size:17px;text-align:center;padding:16px;border-radius:12px">Text or call them now</a>
<p style="font-size:13px;color:#77777f;margin:14px 0 0">${row.email ? 'They were also emailed their own start link.' : 'They gave no email, so your text is the only message they get.'}</p></div>`,
  });
}

async function ringOwner(row, missed, say = '') {
  if (!ownerAwake()) return { ok: false, skipped: 'outside 7am-10pm' };
  const r = await sb('clients?client_slug=eq.aileadintel&select=forwarding_number,alert_sms_number&limit=1');
  const c = r.ok ? (await r.json())[0] || {} : {};
  const to = c.forwarding_number || c.alert_sms_number;
  if (!to) return { ok: false, error: 'no owner number' };
  const d = String(row.phone || '').replace(/\D/g, '').slice(-10).split('');
  const spoken = d.length === 10 ? `${d.slice(0, 3).join(', ')}. ${d.slice(3, 6).join(', ')}. ${d.slice(6).join(', ')}` : '';
  return sendSpokenCall({ to, from: DEMO_NUMBER, message: say ? `${say}${spoken ? ` Their number is ${spoken}.` : ''}` : `New Facebook lead. ${firstName(row.contact_name) || 'Someone'} just filled out your form.${missed ? ` They miss ${missed.replace(/[–-]/g, ' to ').replace('+', ' or more')} calls a week.` : ''}${spoken ? ` Their number is ${spoken}.` : ''} Open your email to text them in one tap.` });
}
