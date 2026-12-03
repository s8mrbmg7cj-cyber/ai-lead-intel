// /api/refund — someone asks for their $79 back (see /terms#guarantee). Emails the owner, who
// refunds it by hand in Stripe. It says "got it" only when that email was really accepted.
import { rateLimit, getClientIp } from '../lib/rate-limit.js';
import { parseNotifyTo } from '../lib/notify-to.js';
import { esc } from '../lib/fb-lead.js';

const EMAIL = /^[^\s@,<>]+@[^\s@,<>]+\.[A-Za-z]{2,}$/;
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!rateLimit('refund:' + getClientIp(req), 5, 3600).ok) return res.status(429).json({ error: 'Too many tries. Wait an hour and try again.' });
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const email = String(b.email || '').trim().slice(0, 160), note = String(b.note || '').trim().slice(0, 1000);
  if (b._gotcha) return res.status(200).json({ ok: true });
  if (!EMAIL.test(email)) return res.status(400).json({ error: 'Type the email you signed up with.' });
  const to = parseNotifyTo(process.env.NOTIFY_EMAIL || '').to;
  try {
    if (!to.length) throw new Error('NOTIFY_EMAIL missing');
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'AI Lead Intel <hello@aileadintel.com>', to, reply_to: email, subject: `Refund request: ${email}`,
        html: `<div style="max-width:480px;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;font-size:16px;line-height:1.5;color:#1b1b22"><p><b>${esc(email)}</b> asked for their $79 back.</p>${note ? `<p style="white-space:pre-wrap">${esc(note)}</p>` : ''}<p>1. In Stripe, find the customer with this email.<br>2. Check that their first payment was in the last 30 days.<br>3. Refund it and cancel their plan.<br>4. Reply to this email to tell them it's done.</p></div>`,
      }),
    });
    if (!r.ok) throw new Error(`resend ${r.status} ${(await r.text()).slice(0, 160)}`);
    console.log('[refund] request sent to owner');
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('[refund]', e.message);
    return res.status(502).json({ error: "That didn't send. Please try again in a minute." });
  }
}
