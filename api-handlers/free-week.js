// /api/free-week — hourly cron (vercel.json). See lib/free-week.js.
import { runFreeWeek } from '../lib/free-week.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  // An unset secret must never match "Bearer undefined".
  const cron = process.env.CRON_SECRET, admin = process.env.ADMIN_API_TOKEN;
  const ok = (cron && req.headers.authorization === `Bearer ${cron}`) || (admin && req.headers['x-admin-token'] === admin);
  if (!ok) return res.status(401).json({ error: 'Unauthorized' });
  try { return res.status(200).json(await runFreeWeek()); }
  catch (e) { console.error('[free-week]', e.message); return res.status(500).json({ error: 'failed' }); }
}
