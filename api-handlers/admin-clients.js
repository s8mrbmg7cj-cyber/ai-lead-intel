// /api/admin-clients — the list behind /admin. The browser can't read other people's
// rows (RLS), so the signed-in admin gets them through here.
//   GET                         → { success, clients }
//   POST { id, ai_setup_status } → changes one client's setup status
import { requireAdmin } from '../lib/auth.js';
import { sb } from '../lib/calendar-booking.js';

const COLS = 'id,created_at,business_name,client_slug,business_type,plan,status,payment_status,active,ai_setup_status,twilio_number,vapi_assistant_id,vapi_phone_number_id,notify_email,phone_number,forwarding_number,transfer_destination,ai_personality';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!requireAdmin(req, res)) return;
  if (req.method === 'GET') {
    const r = await sb(`clients?select=${COLS}&order=created_at.desc&limit=500`);
    const rows = await r.json().catch(() => null);
    if (!r.ok || !Array.isArray(rows)) { console.error('[admin-clients]', r.status, JSON.stringify(rows).slice(0, 300)); return res.status(500).json({ success: false, error: (rows && rows.message) || 'Could not load clients' }); }
    return res.status(200).json({ success: true, clients: rows });
  }
  if (req.method === 'POST') {
    const { id, ai_setup_status: st } = req.body || {};
    if (!/^[0-9a-f-]{36}$/i.test(String(id)) || !['pending', 'ready', 'live'].includes(st)) return res.status(400).json({ success: false, error: 'Bad request' });
    const r = await sb(`clients?id=eq.${id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ ai_setup_status: st }) });
    if (!r.ok) return res.status(500).json({ success: false, error: `Save failed (${r.status})` });
    return res.status(200).json({ success: true });
  }
  return res.status(405).json({ success: false, error: 'Method not allowed' });
}
