// lib/real-phone.js — is this a phone number that can exist? (2026-12-02)
// A sign-up with area code 255 (no such place) took a card, then Vapi refused the number and
// the customer got no AI. Twilio's basic Lookup is free and knows every area code in use.
// Only a clear "no" is false: if Twilio is down or slow we let the person through.
export async function realPhone(raw) {
  const d = String(raw || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(d)) return false;
  const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: tok } = process.env;
  if (!sid || !tok) return true;
  try {
    const r = await fetch(`https://lookups.twilio.com/v2/PhoneNumbers/%2B1${d}`, {
      headers: { Authorization: 'Basic ' + Buffer.from(`${sid}:${tok}`).toString('base64') }, signal: AbortSignal.timeout(2500) });
    if (!r.ok) { console.error('[real-phone] lookup', r.status); return true; }
    return (await r.json()).valid !== false;
  } catch (e) { console.error('[real-phone]', e.message); return true; }
}
export const BAD_PHONE = "That phone number doesn't look right. Check the area code and try again.";
