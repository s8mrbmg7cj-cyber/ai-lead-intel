// lib/lead-text-alert.js
// Texts to the business owner's cell. Approved by the carriers 2026-12-02 for OWNERS ONLY,
// who ticked the box on /finish or /onboarding.html (clients.alert_sms_number is set only
// then). Never use this to text callers or prospects. The wording follows the sample
// messages on the approved Twilio campaign: starts "AI Lead Intel:", ends with STOP.

// The numbers on the approved campaign are the client AI numbers and this demo line.
// TWILIO_PHONE_NUMBER may be the toll-free one, which is not approved.
const FALLBACK_FROM = '+19067622478';

export function toE164(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d[0] === '1') return `+${d}`;
  return '';
}

// Plain characters only: one curly quote or emoji more than doubles what a text costs.
const plain = (s, n) => {
  const t = String(s || '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 3).replace(/\s+\S*$/, '') + '...' : t;
};
const phone = (raw) => { const d = toE164(raw).slice(2); return d ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : ''; };

export function leadText({ businessName, leadName, callbackNumber, need, urgent, hungUp }) {
  if (hungUp) return `AI Lead Intel: Missed call for ${plain(businessName, 40) || 'your business'} from ${phone(callbackNumber) || 'a hidden number'}. They hung up before saying what they need. Reply STOP to opt out.`;
  const who = [plain(leadName, 40), phone(callbackNumber), plain(need, 150).replace(/[.\s]+$/, '')].filter(Boolean).join(', ');
  return `AI Lead Intel: ${urgent ? 'Urgent' : 'New'} lead for ${plain(businessName, 40) || 'your business'} - ${who || 'a caller'}. Full call summary is in your email. Reply STOP to opt out.`;
}

export function welcomeText(businessName) {
  return `AI Lead Intel: You're signed up for new-lead text alerts for ${plain(businessName, 40) || 'your business'}. Msg frequency varies (about one per call). Msg & data rates may apply. Reply HELP for help, STOP to opt out.`;
}

// Returns { ok, sid?, skipped?, error? }. Never throws.
export async function sendOwnerText({ client, body }) {
  try {
    const to = toE164(client?.alert_sms_number);
    if (!to) return { ok: false, skipped: 'not_opted_in' };
    const sid = process.env.TWILIO_ACCOUNT_SID, tok = process.env.TWILIO_AUTH_TOKEN;
    if (!sid || !tok) return { ok: false, skipped: 'twilio_not_configured' };
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(`${sid}:${tok}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: to, From: toE164(client.twilio_number) || FALLBACK_FROM, Body: body }),
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { console.error('[owner-text] failed:', r.status, j.code || '', j.message || ''); return { ok: false, error: j.message || String(r.status) }; }
    console.log('[owner-text] sent, sid', j.sid);
    return { ok: true, sid: j.sid };
  } catch (e) { console.error('[owner-text] error:', e.message); return { ok: false, error: e.message }; }
}

// "queued" only means Twilio took it. This says if the phone got it.
export async function textStatus(msgSid) {
  const sid = process.env.TWILIO_ACCOUNT_SID, tok = process.env.TWILIO_AUTH_TOKEN;
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages/${encodeURIComponent(msgSid)}.json`, { headers: { Authorization: 'Basic ' + Buffer.from(`${sid}:${tok}`).toString('base64') } });
  const j = await r.json().catch(() => ({}));
  return { status: j.status, error_code: j.error_code ?? null, segments: j.num_segments };
}
