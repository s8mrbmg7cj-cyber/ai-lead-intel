// lib/lead-call-alert.js
// Phone-CALL lead alert to the business owner. Built 2026-11-30 because SMS
// from our numbers is blocked until the A2P 10DLC campaign is approved, and
// voice calls need no carrier registration. The owner's phone rings from their
// own AI number and a voice reads: who called, the callback number (twice,
// digit by digit), and what they need. If voicemail answers, the message is
// left after the beep (AMD DetectMessageEnd).

import { okToRing } from './quick-setup.js';

function toE164(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d[0] === '1') return `+${d}`;
  if (String(raw).trim().startsWith('+')) return `+${d}`;
  return '';
}

const xml = (s) => String(s || '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

// "8015550142" -> "8, 0, 1. 5, 5, 5. 0, 1, 4, 2" so TTS reads digits, not "eight billion".
function spokenDigits(num) {
  const d = String(num || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (d.length !== 10) return d.split('').join(', ');
  return [d.slice(0, 3), d.slice(3, 6), d.slice(6)].map((g) => g.split('').join(', ')).join('. ');
}

export function buildLeadCallTwiml({ businessName, leadName, callbackNumber, need, hot }) {
  const v = 'Polly.Joanna-Neural';
  const biz = businessName || 'your business';
  const who = leadName ? `${leadName}` : 'A caller';
  const num = callbackNumber && String(callbackNumber).replace(/\D/g, '').length >= 10 ? spokenDigits(callbackNumber) : '';
  const needLine = need ? ` They said: ${String(need).slice(0, 280)}` : '';
  const intro = `${hot ? 'Urgent. ' : ''}New lead for ${biz}, from your A I receptionist.`;
  const body = `${who} called.${needLine}${num ? ` Call them back at ${num}.` : ''}`;
  const again = num ? `Again, the number is ${num}.` : '';
  return `<Response><Pause length="1"/><Say voice="${v}">${xml(intro)}</Say><Pause length="1"/><Say voice="${v}">${xml(body)}</Say><Pause length="1"/>` +
    (again ? `<Say voice="${v}">${xml(again)}</Say>` : '') +
    `<Say voice="${v}">${xml('The full details are in your email. Goodbye.')}</Say></Response>`;
}

// Returns { ok, sid?, skipped?, error? }. Never throws.
export async function sendLeadCallAlert({ client, leadName, callbackNumber, need, hot }) {
  try {
    if (client && client.call_alerts === false) return { ok: false, skipped: 'call_alerts_off' };
    if (!okToRing(client.transfer_destination)) return { ok: false, skipped: 'outside_ring_hours' };
    const to = toE164(client.forwarding_number || client.alert_sms_number || '');
    if (!to) return { ok: false, skipped: 'no_owner_number' };
    const sid = process.env.TWILIO_ACCOUNT_SID, tok = process.env.TWILIO_AUTH_TOKEN;
    const from = toE164(client.twilio_number || process.env.TWILIO_PHONE_NUMBER || '');
    if (!sid || !tok || !from) return { ok: false, skipped: 'twilio_not_configured' };
    // Never ring the owner with a lead whose callback is the owner's own phone.
    if (toE164(callbackNumber) && toE164(callbackNumber) === to) return { ok: false, skipped: 'caller_is_owner' };

    const twiml = buildLeadCallTwiml({ businessName: client.business_name, leadName, callbackNumber, need, hot });
    const form = new URLSearchParams({
      To: to, From: from, Twiml: twiml,
      MachineDetection: 'DetectMessageEnd', // voicemail: speak after the beep
      // When the owner's cell IS the business line, unanswered calls forward to
      // the AI after ~20s. Hang up first so the alert doesn't ring the AI itself.
      Timeout: toE164(client.phone_number) === to ? '15' : '25',
    });
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json`, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(`${sid}:${tok}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { console.error('[lead-call-alert] failed:', r.status, j.message || ''); return { ok: false, error: j.message || String(r.status) }; }
    console.log('[lead-call-alert] calling owner, sid', j.sid);
    return { ok: true, sid: j.sid };
  } catch (e) {
    console.error('[lead-call-alert] error:', e.message);
    return { ok: false, error: e.message };
  }
}

// Plain spoken call to one number (used for Andrew's own "new Facebook lead"
// alert). Message is read twice. Returns { ok, sid?, error? }.
export async function sendSpokenCall({ to, from, message }) {
  try {
    const sid = process.env.TWILIO_ACCOUNT_SID, tok = process.env.TWILIO_AUTH_TOKEN;
    const T = toE164(to), F = toE164(from || process.env.TWILIO_PHONE_NUMBER || '');
    if (!sid || !tok || !T || !F) return { ok: false, error: 'not configured' };
    const v = 'Polly.Joanna-Neural';
    const twiml = `<Response><Pause length="1"/><Say voice="${v}">${xml(message)}</Say><Pause length="1"/><Say voice="${v}">${xml('Again. ' + message)}</Say></Response>`;
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json`, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(`${sid}:${tok}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: T, From: F, Twiml: twiml, MachineDetection: 'DetectMessageEnd', Timeout: '25' }),
    });
    const j = await r.json().catch(() => ({}));
    return r.ok ? { ok: true, sid: j.sid } : { ok: false, error: j.message || String(r.status) };
  } catch (e) { return { ok: false, error: e.message }; }
}
