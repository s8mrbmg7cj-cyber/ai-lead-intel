// lib/quick-setup.js — the short "turn it on" signup (2026-12-02).
//
// Before the card we only need business, cell, email and trade (their Facebook form
// has all four). Everything else gets a good default so the AI works the moment they
// pay, then /finish asks towns, prices and jobs and saves the real answers.
// This file turns either one into the clients columns provision.js reads.
//
// Owner answers end up inside a prompt that Vapi renders with LiquidJS, so curly
// braces and line breaks are stripped from everything they type.

import { tradeDefaults } from '../public/js/trades.js';

export const TRADES = {
  plumbing: 'Plumbing', hvac: 'HVAC', roofing: 'Roofing', electrician: 'Electrical', cleaning: 'Cleaning', other: 'Home services',
};

// Meta sends the answer as shown on the form ("Plumbing") or as its key.
export function tradeKey(raw) {
  const t = String(raw || '').toLowerCase();
  if (/plumb|drain/.test(t)) return 'plumbing';
  if (/hvac|heat|cool|\bair\b/.test(t)) return 'hvac';
  if (/roof/.test(t)) return 'roofing';
  if (/electri/.test(t)) return 'electrician';
  if (/clean/.test(t)) return 'cleaning';
  return t.trim() ? 'other' : '';
}

const TZ = new Set(['America/New_York', 'America/Detroit', 'America/Indiana/Indianapolis', 'America/Kentucky/Louisville', 'America/Chicago', 'America/Denver', 'America/Boise', 'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu']);
const RING = { any: null, day: [7, 21], work: [8, 17], never: 'never' };
const clean = (s, n) => String(s ?? '').replace(/[{}\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const list = (a, n) => (Array.isArray(a) ? a : []).map((x) => clean(x, 80)).filter(Boolean).slice(0, n);
const ampm = (h) => (h === 12 ? '12 PM' : h > 12 ? `${h - 12} PM` : `${h} AM`);

// ── Ring hours ── stored in clients.transfer_destination as
//   "any" | "never" | "7-21 America/Denver"
// and read by the lead alert call so a phone never rings outside them.
export function ringHoursValue(ring, tz) {
  const r = RING[ring];
  if (r === 'never') return 'never';
  if (!r) return 'any';
  return `${r[0]}-${r[1]} ${TZ.has(tz) ? tz : 'America/New_York'}`;
}
// True unless the owner told us not to ring right now. Anything we don't
// recognise (older clients, hand-typed text) rings, exactly as before.
export function okToRing(value, now = new Date()) {
  const v = String(value || '').trim();
  if (v === 'never') return false;
  const m = v.match(/^(\d{1,2})-(\d{1,2}) ([A-Za-z_/]+)$/);
  if (!m) return true;
  try {
    const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: m[3], hour: 'numeric', hourCycle: 'h23' }).format(now));
    return h >= Number(m[1]) && h < Number(m[2]);
  } catch (_) { return true; }
}

// The same rule for the AI, worked out by Vapi when the call starts (LiquidJS), so
// the model reads a plain ON or OFF instead of comparing clock times itself.
export function transferHoursPrompt(value) {
  const m = String(value || '').match(/^(\d{1,2})-(\d{1,2}) ([A-Za-z_/]+)$/);
  if (!m || !TZ.has(m[3])) return '';
  return '\n\n# ARE LIVE TRANSFERS ON RIGHT NOW?\n'
    + `{% assign hr = "now" | date: "%H", "${m[3]}" | plus: 0 %}{% if hr >= ${m[1]} and hr < ${m[2]} %}`
    + 'Live transfers are ON. Follow the emergency transfer rules above.'
    + '{% else %}'
    + 'Live transfers are OFF for the night. This overrides every transfer rule above. NEVER use the transferCall tool on this call, '
    + 'even for an emergency and even if they beg, and never say you are connecting them or getting someone on the line. '
    + 'Get their name, number, address and what is wrong, then say: "I\'ve marked this urgent for the owner. I can\'t promise when they\'ll see it tonight, '
    + 'so if it isn\'t safe to wait, please get other help right away." Do not name or suggest other companies, and don\'t talk about transfers being off.'
    + '{% endif %}';
}

// The ad page (/free) takes only a cell and email before the card, so the account starts
// with this name and /finish asks for the real one. It reads fine in our emails, but it
// must never be said to a caller.
export const NO_NAME = 'your business';
export const hasName = (n) => { const t = String(n || '').trim().toLowerCase(); return !!t && t !== NO_NAME; };

export function readQuick(body) {
  // Not asked yet (the one-tap sign-up): use the usual jobs and emergencies for the trade.
  const on = (a) => a.filter((o) => o.on).map((o) => o.t), d = tradeDefaults(body.industry);
  const jobs = Array.isArray(body.jobs) ? body.jobs : on(d.jobs), emergencies = Array.isArray(body.emergencies) ? body.emergencies : on(d.emg);
  const fee = ['free', 'fee', 'skip'].includes(body.estimate) ? body.estimate : 'skip';
  return {
    trade: TRADES[body.industry] ? body.industry : 'other',
    business: clean(body.business_name, 80),
    jobs: list(jobs, 14),
    area: clean(body.service_area, 200),
    ring: Object.prototype.hasOwnProperty.call(RING, body.ring) ? body.ring : 'any',
    tz: String(body.tz || ''),
    estimate: fee,
    fee: fee === 'fee' ? clean(body.estimate_fee, 12).replace(/[^\d.]/g, '') : '',
    emergencies: list(emergencies, 10),
    not_done: clean(body.not_done, 200),
  };
}

// → the clients columns, replacing what generateAiConfig() builds for the long form.
export function quickConfig(q) {
  const trade = TRADES[q.trade];
  const kind = q.trade === 'other' ? 'local service' : trade === 'HVAC' ? 'HVAC' : trade.toLowerCase();
  const jobs = q.jobs.join(', ');
  const emerg = q.emergencies.join('; ');
  const ringVal = ringHoursValue(q.ring, q.tz);
  const win = ringVal.match(/^(\d+)-(\d+) (.+)$/);
  const transfers = q.ring !== 'never' && q.emergencies.length > 0;
  const article = /^[aeiou]|^HVAC/i.test(kind) ? 'an' : 'a';
  const named = hasName(q.business);

  const price = q.estimate === 'free' ? 'Estimates are free. You may tell callers that.'
    : q.estimate === 'fee' && q.fee ? `The fee to come out is $${q.fee}. Tell callers this if they ask what it costs.`
    : 'Do not say whether estimates or visits are free or cost money. Say the owner will go over that when they call back.';

  const P = [
    `You are the AI receptionist for ${named ? `${q.business}, ` : ''}${article} ${kind} business. You answer the phone when the owner can't.`,
    ...(named ? [] : ["You have not been given the business's name. Never make one up. If a caller asks, say you're the assistant for the owner and the owner will call them back."]),
    '', '# WHAT THEY DO',
    jobs ? `Jobs they do: ${jobs}.` : `They do ${kind} work. If you are not sure they do a job, take the details and say the owner will confirm.`,
    'If a caller asks for a related job that is not listed, do not turn them away. Take the details and say the owner will confirm.',
  ];
  if (q.not_done) P.push(`Jobs they do NOT do: ${q.not_done}. If a caller wants one of these, kindly say that's not something they do. Do not offer a callback for it unless the caller asks for one.`);
  if (q.area) P.push('', '# WHERE THEY WORK', `They mainly work in: ${q.area}.`, 'Never turn a caller away because of where they are. If it sounds far, take their details and say the team will confirm they can get there.');
  P.push('', '# PRICES', price, 'Never quote, guess or estimate any other price. Say the owner will go over the price with them.');
  P.push('', '# WHAT TO GET ON EVERY CALL', '- What they need', '- Their name', '- Best callback number', '- The address for the job', '- How soon they need it');
  P.push('', '# SAFETY FIRST', 'If they smell gas, see fire or smoke, have a carbon monoxide alarm going off, see sparks or a downed power line, or someone is hurt: tell them to get somewhere safe and call 911 right away (or the gas company for a gas smell). Then take their name and number if they are safe.');
  if (emerg) P.push('', '# WHAT COUNTS AS AN EMERGENCY', `The owner said these are emergencies: ${emerg}.`, 'For these, get their name, number, address and what is happening first, and move fast.');
  P.push('', '# IF THEY WERE JUST TRANSFERRED BACK TO YOU', 'If a caller says they were just connected and nobody picked up, say sorry, the owner has their details and will call back as soon as possible. Do not ask for everything again and do not transfer again.');
  P.push('', '# HARD RULES',
    '- Never invent prices, jobs, hours or arrival times.',
    '- Never promise that someone is on the way or will come at a set time, unless you just booked that time on the calendar.',
    "- If you're not sure, take their details and say someone will call them back.",
    '- Never offer or agree to text, email or send anything. You cannot send messages.');

  const when = q.ring === 'never' ? 'Never rings your cell. Every call is emailed to you.'
    : win ? `Your cell rings ${ampm(+win[1])} to ${ampm(+win[2])}. Outside those hours you get an email.` : 'Your cell can ring any time.';
  return {
    business_type: trade,
    ai_prompt: P.join('\n'),
    ai_greeting: `Hi, thanks for calling${named ? ` ${q.business}` : ''}! What can we do for you today?`,
    caller_greeting: `Hi, thanks for calling${named ? ` ${q.business}` : ''}! I'm ${named ? 'their' : 'the'} AI assistant, and this call may be transcribed. What can we do for you today?`,
    ai_personality: 'Warm and friendly, talks like a real person',
    voice_style: 'warm_female',
    emergency_rules: emerg || null,
    offer_urgent_transfer: transfers,
    transfer_destination: ringVal,
    transfer_behavior: `${when}${transfers ? ` Connects these calls to you live: ${emerg}.` : ''}`,
    services_offered: jobs, service_area: q.area,
    services_summary: `${jobs || trade}${q.area ? `. Works in ${q.area}` : ''}${q.not_done ? `. Does not do: ${q.not_done}` : ''}`,
    faq_summary: price,
    setup_complete: true, // nothing left for /setup to ask
  };
}
