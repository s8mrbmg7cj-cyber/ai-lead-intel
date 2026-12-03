// api/save-setup.js
//
// ES MODULE, ZERO npm dependencies. Uses plain fetch against Supabase's REST + Auth
// HTTP endpoints, so it avoids BOTH past crashes:
//   - "require is not defined in ES module scope"  (no require)
//   - "Node.js 20 without native WebSocket"        (no @supabase/supabase-js / realtime)
//
// Env vars (set in Vercel → Settings → Environment Variables):
//   SUPABASE_URL                 (optional — defaults below)
//   SUPABASE_ANON_KEY            (optional — defaults below)
//   SUPABASE_SERVICE_ROLE_KEY    (RECOMMENDED — lets the save bypass RLS so it always works)

// See the note in api/provision.js: the hardcoded fallback that used to be
// here named a Supabase project that no longer exists, so an unset env var
// failed silently against a dead host instead of saying it was unset.
const SUPABASE_URL = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'sb_publishable_GI1rZV3MZvCdL5Lvz9NNfA_bTjQQSbY';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';

import { sendOwnerText, welcomeText, toE164 } from '../lib/lead-text-alert.js';
import { realPhone, BAD_PHONE } from '../lib/real-phone.js';
import { readQuick, quickConfig, tradeKey, hasName, TRADES } from '../lib/quick-setup.js';

const ALLOWED_FIELDS = [
  'business_type', 'caller_greeting', 'ai_personality', 'voice_style',
  'business_hours', 'service_area', 'services_offered',
  'forwarding_number', 'transfer_destination', 'emergency_rules',
];

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch { return {}; } }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
}

// Verify the user's JWT by asking Supabase Auth who it belongs to.
async function getUser(token) {
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
  });
  if (!r.ok) return null;
  return r.json();
}

export default async function handler(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!token) { res.status(401).json({ error: 'Missing authentication token' }); return; }

    const user = await getUser(token);
    if (!user || !user.id) { res.status(401).json({ error: 'Invalid or expired session' }); return; }
    const userId = user.id;

    const body = await readJsonBody(req);
    const clientSlug = body.client_slug;
    if (!clientSlug) { res.status(400).json({ error: 'Missing client_slug' }); return; }

    // phone-setup.html saves only the owner's call-routing choice. Handle it on
    // its own so it doesn't mark setup complete or re-run provisioning.
    if (body.phone_setup_method !== undefined && Object.keys(body).length === 2) {
      const m = String(body.phone_setup_method || '');
      if (!['forward', 'dedicated'].includes(m)) { res.status(400).json({ error: 'bad method' }); return; }
      const k = SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;
      const pr = await fetch(`${SUPABASE_URL}/rest/v1/clients?client_slug=eq.${encodeURIComponent(clientSlug)}`
        + `&owner_user_id=eq.${encodeURIComponent(userId)}`, {
        method: 'PATCH',
        headers: { apikey: k, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY || token}`, 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify({ phone_setup_method: m }),
      });
      const rows = await pr.json().catch(() => []);
      if (!pr.ok || !Array.isArray(rows) || !rows.length) { res.status(pr.ok ? 403 : 500).json({ error: 'save failed' }); return; }
      res.status(200).json({ ok: true, phone_setup_method: m });
      return;
    }

    const update = { setup_complete: true };
    let newlyTexting = false;
    // /finish: the questions asked after the card. Built into the same AI setup as sign-up.
    if (body.quick && typeof body.quick === 'object') {
      const k = SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;
      const cr = await fetch(`${SUPABASE_URL}/rest/v1/clients?client_slug=eq.${encodeURIComponent(clientSlug)}&owner_user_id=eq.${encodeURIComponent(userId)}&select=business_name,business_type,alert_sms_number,forwarding_number&limit=1`, {
        headers: { apikey: k, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY || token}` } });
      const row = cr.ok ? (await cr.json().catch(() => []))[0] : null;
      if (!row) { res.status(cr.ok ? 403 : 500).json({ error: 'Account not found' }); return; }
      // People from the ad page paid before telling us these two, so /finish sends them.
      const q = readQuick({ ...body.quick, business_name: hasName(row.business_name) ? row.business_name : body.quick.business_name, industry: TRADES[body.quick.industry] ? body.quick.industry : tradeKey(row.business_type) || 'other' });
      if (!hasName(q.business)) { res.status(400).json({ error: 'Type your business name.' }); return; }
      Object.assign(update, quickConfig(q), { business_name: q.business });
      // The text box. Ticked saves their cell, unticked turns texts off, and a page that
      // never showed the box changes nothing.
      if (body.quick.sms_opt_in === true) {
        const cell = toE164(body.quick.sms_cell);
        if (!cell) { res.status(400).json({ error: 'Type the cell number to text.' }); return; }
        if (!(await realPhone(cell))) { res.status(400).json({ error: BAD_PHONE }); return; }
        update.alert_sms_number = cell;
        // The cell from sign-up can't be rung? Use this one for calls too.
        if (!(await realPhone(row.forwarding_number))) update.forwarding_number = cell;
        newlyTexting = cell !== toE164(row.alert_sms_number);
        console.log('[save-setup] owner ticked the text box on /finish', clientSlug);
      } else if (body.quick.sms_opt_in === false) update.alert_sms_number = null;
    }
    for (const key of ALLOWED_FIELDS) {
      if (key in body) update[key] = body[key] ?? null;
    }

    // Prefer the service role key (bypasses RLS → always works). Fall back to the
    // user's own token (works only if you have an RLS UPDATE policy for owners).
    const usingService = !!SUPABASE_SERVICE_ROLE_KEY;
    const apiKey = usingService ? SUPABASE_SERVICE_ROLE_KEY : SUPABASE_ANON_KEY;
    const bearer = usingService ? SUPABASE_SERVICE_ROLE_KEY : token;

    const url = `${SUPABASE_URL}/rest/v1/clients`
      + `?client_slug=eq.${encodeURIComponent(clientSlug)}`
      + `&owner_user_id=eq.${encodeURIComponent(userId)}`;

    const r = await fetch(url, {
      method: 'PATCH',
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${bearer}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      },
      body: JSON.stringify(update),
    });

    const rows = await r.json().catch(() => []);
    if (!r.ok) {
      console.error('save-setup db error', r.status, rows);
      res.status(500).json({ error: (rows && rows.message) || 'Database update failed' });
      return;
    }
    if (!Array.isArray(rows) || rows.length === 0) {
      res.status(403).json({ error: 'No matching client row. Add an RLS UPDATE policy for owners, or set SUPABASE_SERVICE_ROLE_KEY.' });
      return;
    }

    // Kick off provisioning (best-effort). The save already succeeded above, so a
    // provisioning failure won't fail the save — it just gets logged and reported.
    let provision = null;
    try {
      const base = process.env.SITE_URL
        || (req.headers.host ? `https://${req.headers.host}` : 'https://aileadintel.com');
      const pr = await fetch(`${base}/api/provision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ client_slug: clientSlug }),
      });
      provision = await pr.json().catch(() => ({}));
      if (!pr.ok) console.error('save-setup: provision failed', pr.status, provision);
    } catch (e) {
      console.error('save-setup: provision call threw', e);
      provision = { error: String(e && e.message || e) };
    }

    if (newlyTexting) await sendOwnerText({ client: rows[0], body: welcomeText(rows[0].business_name) });

    res.status(200).json({ ok: true, client_slug: clientSlug, provision });
  } catch (err) {
    console.error('save-setup error', err);
    res.status(500).json({ error: err?.message || 'Unexpected server error' });
  }
}
