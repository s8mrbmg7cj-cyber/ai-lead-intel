// lib/free-week.js — looks after a new customer during their free week (2026-12-02).
//
// vercel.json runs /api/free-week every hour. Each customer gets at most one email a run:
//   setup1  ~2 hours after signup, only if their missed calls don't reach the AI yet
//   setup2  a day after signup, same check. Andrew gets an email too, so he can help
//   recap   in the last 2 days of the free week: calls caught, and when the charge starts
// The "first real call" wording lives in api/vapi/call-ended.js and uses claim() below.
//
// What was sent is kept in clients.notes as "fu:setup1@<ms>". claim() writes it BEFORE the
// email goes out and only one caller can win, so nobody gets the same email twice.

import { GUARANTEE, GUARANTEE_TITLE } from './guarantee.js';
import { sb, PUBLIC_BASE_URL } from './calendar-booking.js';
import { parseNotifyTo } from './notify-to.js';

const H = 3600e3;
const START = '2026-12-03T05:30:00Z'; // nobody who signed up before this was built
const ten = (n) => String(n || '').replace(/\D/g, '').slice(-10);
const pretty = (n) => { const d = ten(n); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : ''; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const line = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t; };
const mt = (o) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Denver', ...o });
export const daytime = (now) => { const h = Number(mt({ hour: 'numeric', hourCycle: 'h23' }).format(now)); return h >= 8 && h < 19; };

export const isNew = (c) => Date.parse(c.paid_at) >= Date.parse(START);

// ── what counts as a real customer call ──
export function isRealCall(call, client) {
  const who = ten(call.caller_number);
  const own = [client.forwarding_number, client.alert_sms_number, client.phone_number].map(ten).filter((x) => x.length === 10);
  return !own.includes(who) && Number(call.duration_seconds) >= 15 && Number(call.lead_score) >= 1 && call.outcome !== 'Sales call or spam';
}

// ── sent markers ──
const sentAt = (client, step) => Number((String(client.notes || '').match(new RegExp(`fu:${step}@(\\d+)`)) || [])[1]) || 0;
export async function claim(client, step, now = Date.now()) {
  if (sentAt(client, step)) return false;
  const notes = `${client.notes ? client.notes + ' | ' : ''}fu:${step}@${now}`;
  const r = await sb(`clients?id=eq.${client.id}&or=(notes.is.null,notes.not.like.${encodeURIComponent(`"*fu:${step}@*"`)})`, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ notes }) });
  const rows = r.ok ? await r.json().catch(() => []) : [];
  if (!r.ok) console.error('[free-week] claim', step, r.status);
  if (!rows.length) return false;
  client.notes = notes;
  return true;
}
// The email didn't go out, so let the next hour try again.
async function unclaim(client, step) {
  client.notes = String(client.notes || '').replace(new RegExp(`( \\| )?fu:${step}@\\d+`), '');
  await sb(`clients?id=eq.${client.id}`, { method: 'PATCH', body: JSON.stringify({ notes: client.notes }) });
}

// ── which email, if any ── (pure, so every case can be tested)
export function pickStep({ client, sub, calls, now }) {
  if (!['trialing', 'active'].includes(sub.status) || sub.cancel_at_period_end || sub.cancel_at) return '';
  if (!daytime(now)) return '';
  const left = sub.status === 'trialing' && sub.trial_end ? sub.trial_end * 1000 - now : 0;
  if (left > 0 && left <= 48 * H) return sentAt(client, 'recap') ? '' : 'recap';
  if (client.phone_setup_method || calls.some((c) => isRealCall(c, client))) return '';
  const age = now - Date.parse(client.paid_at), one = sentAt(client, 'setup1');
  if (!one) return age >= 2 * H ? 'setup1' : '';
  if (!sentAt(client, 'setup2') && age >= 24 * H && now - one >= 18 * H) return 'setup2';
  return '';
}

// ── the emails ──
// Without a password yet, /phone-setup would only show them a sign-in box.
const setupUrl = (c) => `${PUBLIC_BASE_URL}/${c.owner_user_id ? 'phone-setup' : 'create-password'}?slug=${encodeURIComponent(c.client_slug)}`;
const bizOf = (c) => { const b = line(c.business_name, 80); return /^(your business)?$/i.test(b) ? '' : b; };

function layout({ lines, button, url, after = [] }) {
  const addr = process.env.BUSINESS_POSTAL_ADDRESS || '', p = 'margin:0 0 16px;font-size:16px;line-height:1.5';
  const why = 'You\'re getting this because you have an AI Lead Intel account.';
  const text = [...lines, `${button}:\n${url}`, ...after, 'Andrew\nAI Lead Intel', `${addr ? addr + '\n' : ''}${why}`].join('\n\n');
  const para = (x) => `<p style="${p}">${esc(x).replace(/\n/g, '<br>')}</p>`;
  const html = `<div style="background:#f4f4f6;padding:24px 12px;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1b1b22">
<div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:28px 24px">
${lines.map(para).join('\n')}
<a href="${esc(url)}" style="display:block;background:#ff6a00;color:#fff;text-decoration:none;font-weight:700;font-size:17px;text-align:center;padding:16px;border-radius:12px;margin:0 0 18px">${esc(button)}</a>
${after.map(para).join('\n')}
<p style="margin:0;font-size:16px">Andrew<br>AI Lead Intel</p>
</div>
<p style="max-width:480px;margin:14px auto 0;font-size:12px;line-height:1.5;color:#77777f;text-align:center">${addr ? esc(addr) + '<br>' : ''}${esc(why)}</p></div>`;
  return { text, html };
}

export function buildEmail(step, { client, sub, calls }) {
  const biz = bizOf(client), num = pretty(client.twilio_number), forBiz = biz ? ` for ${biz}` : '';
  if (step === 'setup1') return {
    subject: 'One step left: send your missed calls to your AI',
    ...layout({
      lines: [`Your AI${forBiz} is ready, but it looks like your missed calls aren't going to it yet. Until they do, the callers you miss can't reach it.`, 'It takes about 2 minutes. Pick your phone company, and it shows you what to do. Then it calls your business number to make sure it worked.'],
      button: 'Set up my phone', url: setupUrl(client),
      after: ['Already did it? Ignore this.', 'Stuck? Reply to this email and I\'ll help you.'],
    }),
  };
  if (step === 'setup2') return {
    subject: 'Want help setting up your phone?',
    ...layout({
      lines: [`It looks like your missed calls still aren't reaching your AI${forBiz}. ${sub.status === 'trialing' ? 'Your free week is running' : 'You\'re paying for it'}, and I want you to get some use out of it.`, 'You can do it here in about 2 minutes:'],
      button: 'Set up my phone', url: setupUrl(client),
      after: ['Rather have help? Reply with the name of your phone company and a good time, and I\'ll walk you through it.', ...(num ? [`You can also skip this and give people your AI's number, ${num}. It answers day and night.`] : []), 'Already did it? Ignore this.'],
    }),
  };
  // recap
  const real = calls.filter((c) => isRealCall(c, client)), n = real.length;
  const day = mt({ weekday: 'long', month: 'long', day: 'numeric' }).format(sub.trial_end * 1000);
  const cents = sub.items?.data?.[0]?.price?.unit_amount;
  const price = Number.isFinite(cents) ? `$${cents % 100 ? (cents / 100).toFixed(2) : cents / 100}` : '$79';
  const bill = `Your free week ends ${day}. Your plan is ${price} a month starting then. Want to keep it? You don't have to do anything. If not, cancel before then and pay nothing: ${PUBLIC_BASE_URL}/account`;
  if (n) {
    const list = real.slice(0, 5).map((c) => { const p = pretty(c.caller_number), who = line(c.caller_name, 40); return `• ${[who, p].filter(Boolean).join(', ') || 'Caller'}${c.summary ? `: ${line(String(c.summary).split(/(?<=[.!?])\s/)[0], 130)}` : ''}`; });
    return {
      subject: `Your AI answered ${n} call${n === 1 ? '' : 's'} this week`,
      ...layout({
        lines: [`Here's what your AI did${forBiz} so far.`, `It answered ${n} customer call${n === 1 ? '' : 's'}:`, list.join('\n') + (n > 5 ? `\n…and ${n - 5} more` : '')],
        button: 'See my calls', url: `${PUBLIC_BASE_URL}/dashboard/${encodeURIComponent(client.client_slug)}`,
        after: [bill, `${GUARANTEE_TITLE}: ${GUARANTEE}`, 'Questions? Reply to this email.'],
      }),
    };
  }
  const on = !!client.phone_setup_method;
  return {
    subject: 'Your free week ends soon',
    ...layout({
      lines: [on ? `Your AI${forBiz} is on, but no customer calls have reached it yet. It's ready for the next one you miss.` : `Your AI${forBiz} hasn't had a customer call yet. It looks like your missed calls aren't going to it.`, on ? 'You can make sure your phone is still set up right:' : 'You can fix that in about 2 minutes:'],
      button: on ? 'Check my phone setup' : 'Set up my phone', url: setupUrl(client),
      after: [bill, `${GUARANTEE_TITLE}: ${GUARANTEE}`, 'Want help? Reply to this email and I\'ll walk you through it.'],
    }),
  };
}

function helpAlert(client) {
  const biz = bizOf(client) || 'A new customer', cell = pretty(client.forwarding_number || client.alert_sms_number), e = ten(client.forwarding_number || client.alert_sms_number);
  const lines = [`${biz} signed up but their missed calls still don't reach their AI.`, 'They gave a card, so they want it working. A quick call or text to help is worth it. I just emailed them too.', [cell, client.notify_email].filter(Boolean).join('\n')];
  return {
    subject: `Needs help: ${biz} hasn't set up their phone`,
    text: lines.join('\n\n'),
    html: `<div style="max-width:480px;margin:0 auto;padding:20px;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1b1b22">${lines.map((x) => `<p style="font-size:16px;line-height:1.5;margin:0 0 14px">${esc(x).replace(/\n/g, '<br>')}</p>`).join('')}${cell ? `<a href="tel:+1${e}" style="display:block;background:#ff6a00;color:#fff;text-decoration:none;font-weight:700;font-size:17px;text-align:center;padding:16px;border-radius:12px">Call ${esc(cell)}</a>` : ''}</div>`,
  };
}

async function send(msg, key) {
  try {
    const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(msg) });
    if (!r.ok) console.error('[free-week] resend', r.status, (await r.text()).slice(0, 200));
    return r.ok;
  } catch (e) { console.error('[free-week] resend', e.message); return false; }
}

// ── one hourly run ──
export async function runFreeWeek(now = Date.now()) {
  const since = new Date(Math.max(now - 9 * 24 * H, Date.parse(START))).toISOString();
  const r = await sb(`clients?active=eq.true&status=eq.active&paid_at=gte.${since}&payment_external_id=like.sub_*&twilio_number=not.is.null&select=id,client_slug,business_name,notify_email,forwarding_number,alert_sms_number,phone_number,twilio_number,owner_user_id,phone_setup_method,notes,paid_at,payment_external_id&limit=200`);
  if (!r.ok) throw new Error(`clients ${r.status}`);
  const clients = await r.json(), out = { checked: clients.length, sent: [], failed: 0 };
  const owner = parseNotifyTo(process.env.NOTIFY_EMAIL || '').to;
  for (const c of clients) {
    try {
      if (!c.notify_email || /@aileadintel\.com$/i.test(c.notify_email)) continue;
      const [s, k] = await Promise.all([
        fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(c.payment_external_id)}`, { headers: { Authorization: `Bearer ${(process.env.STRIPE_SECRET_KEY || '').trim()}` } }),
        sb(`calls?client_uuid=eq.${c.id}&created_at=gte.${encodeURIComponent(c.paid_at)}&select=caller_number,caller_name,duration_seconds,lead_score,outcome,summary,created_at&order=created_at.desc&limit=500`),
      ]);
      // Never guess. If we can't see their calls or their plan, say nothing this hour.
      if (!s.ok || !k.ok) { out.failed++; console.error('[free-week]', c.client_slug, 'stripe', s.status, 'calls', k.status); continue; }
      const info = { client: c, sub: await s.json(), calls: await k.json(), now };
      const step = pickStep(info);
      if (!step || !(await claim(c, step, now))) continue;
      const ok = await send({ from: 'Andrew at AI Lead Intel <hello@aileadintel.com>', to: [c.notify_email], reply_to: owner[0] || 'hello@aileadintel.com', ...buildEmail(step, info) }, `fw-${c.id}-${step}`);
      if (!ok) { out.failed++; await unclaim(c, step); continue; }
      out.sent.push(`${c.client_slug}:${step}`);
      if (step === 'setup2' && owner.length) await send({ from: 'AI Lead Intel <hello@aileadintel.com>', to: owner, reply_to: c.notify_email, ...helpAlert(c) }, `fw-${c.id}-help`);
    } catch (e) { out.failed++; console.error('[free-week]', c.client_slug, e.message); }
  }
  console.log('[free-week]', JSON.stringify(out));
  return out;
}
