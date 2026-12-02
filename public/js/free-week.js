// "Start my free week": makes the account and goes straight to the Stripe card page.
// Used by /free, /start and /turn-on. onGo runs just before the card page opens. Towns, prices and jobs are asked after the card (/finish).
export async function startFreeWeek(body, btn, err, label = 'Start my free week', onGo) {
  const reset = (t = label) => { btn.disabled = false; btn.textContent = t; };
  err.hidden = true; btn.disabled = true; btn.textContent = 'Opening the card page…';
  try {
    const r = await fetch('/api/onboarding-submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ flow: 'quick', tz: Intl.DateTimeFormat().resolvedOptions().timeZone, ...body }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.checkout_url) throw new Error(j.error || '');
    if (j.no_trial) { // this email already had its free week: say so before the card page
      err.textContent = 'This email already used its free week, so it would be $79 today. Tap the button to continue, or leave this page and you pay nothing.';
      err.hidden = false; btn.dataset.next = j.checkout_url; return reset('Continue, $79 today');
    }
    if (onGo) { onGo(); await new Promise((r) => setTimeout(r, 350)); } // let the tracking request leave
    location.href = j.checkout_url;
  } catch (x) {
    err.textContent = x.message && !/fetch|network|load failed/i.test(x.message) ? x.message : "That didn't go through. Check your signal and tap the button again.";
    err.hidden = false; reset();
  }
}
