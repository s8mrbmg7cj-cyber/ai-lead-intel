// public/js/calendar-card.js — "Book jobs on your calendar" card.
// One copy used by /phone-setup and the dashboard. Usage:
//   AILCalendarCard.mount(el, { token, slug })
// Fetches /api/calendar?action=mylink and renders either the 4-step connect
// instructions or the "connected" state. Self-styled (scoped .ailcal-*).
(function () {
  var CSS = '' +
    '.ailcal{background:linear-gradient(135deg,rgba(255,106,0,.08),transparent 70%),#14141a;border:1px solid rgba(255,106,0,.28);border-radius:16px;padding:22px;margin:0 0 18px;color:#e9e9ee;font-family:inherit}' +
    '.ailcal-top{display:flex;gap:12px;align-items:center;margin-bottom:10px}' +
    '.ailcal-ic{flex:0 0 38px;height:38px;border-radius:10px;background:rgba(255,106,0,.14);border:1px solid rgba(255,106,0,.3);display:flex;align-items:center;justify-content:center;color:#ff8533}' +
    '.ailcal-eb{font-size:11px;letter-spacing:.14em;text-transform:uppercase;font-weight:700;color:#ff8533}' +
    '.ailcal h3{margin:2px 0 0;font-size:19px;line-height:1.25;color:#fff}' +
    '.ailcal p{margin:8px 0 14px;color:#b6b6c2;font-size:14.5px;line-height:1.55}' +
    '.ailcal ol{margin:0 0 16px;padding:0;list-style:none;counter-reset:s}' +
    '.ailcal li{counter-increment:s;position:relative;padding:7px 0 7px 34px;font-size:14.5px;line-height:1.45;color:#dcdce4}' +
    '.ailcal li:before{content:counter(s);position:absolute;left:0;top:6px;width:22px;height:22px;border-radius:50%;background:rgba(255,106,0,.16);border:1px solid rgba(255,106,0,.35);color:#ff8533;font-size:12px;font-weight:700;display:flex;align-items:center;justify-content:center}' +
    '.ailcal li small{display:block;color:#9a9aa8;font-size:12.5px;margin-top:2px}' +
    '.ailcal-btn{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;box-sizing:border-box;padding:14px 18px;border-radius:12px;background:linear-gradient(135deg,#ff6a00,#ff9a00);color:#fff !important;font-weight:700;font-size:16px;text-decoration:none !important;box-shadow:0 6px 22px rgba(255,106,0,.3)}' +
    '.ailcal-btn:hover{filter:brightness(1.07)}' +
    '.ailcal-ok{display:flex;gap:10px;align-items:flex-start;background:rgba(34,197,94,.08);border:1px solid rgba(34,197,94,.3);border-radius:12px;padding:12px 14px;color:#c9f5d8;font-size:14.5px;line-height:1.5}' +
    '.ailcal-sub{display:block;margin-top:12px;font-size:12.5px;color:#8f8f9c}' +
    '.ailcal-sub a{color:#9a9aa8;text-decoration:underline}';

  function addCss() {
    if (document.getElementById('ailcal-css')) return;
    var s = document.createElement('style'); s.id = 'ailcal-css'; s.textContent = CSS; document.head.appendChild(s);
  }
  var ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>';
  function esc(t) { return String(t || '').replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  function render(el, j) {
    if (j.connected) {
      el.innerHTML = '<div class="ailcal"><div class="ailcal-top"><div class="ailcal-ic">' + ICON + '</div><div><div class="ailcal-eb">Calendar booking</div><h3>Your AI is booking jobs on your calendar</h3></div></div>' +
        '<div class="ailcal-ok">✅ <span>Connected to <b>' + esc(j.email || 'your Google Calendar') + '</b>. Callers are offered your open times (Mon–Fri, 8am–5pm) and each booking shows up on your calendar with their name, number, address and job.</span></div>' +
        '<span class="ailcal-sub">Want different hours? Email <a href="mailto:hello@aileadintel.com">hello@aileadintel.com</a>. · <a href="' + esc(j.disconnect_url) + '">Disconnect</a></span></div>';
      return;
    }
    el.innerHTML = '<div class="ailcal"><div class="ailcal-top"><div class="ailcal-ic">' + ICON + '</div><div><div class="ailcal-eb">Optional · 1 minute</div><h3>Let your AI book jobs on your calendar</h3></div></div>' +
      '<p>Connect your Google Calendar and your AI offers callers your open times and books the job for you — no phone tag.</p>' +
      '<ol>' +
      '<li>Tap <b>Connect Google Calendar</b> below.</li>' +
      '<li>Pick your Google account.</li>' +
      '<li>If Google says <b>"hasn\'t verified this app"</b>, tap <b>Advanced</b> → <b>Go to aileadintel.com</b>.<small>Normal — we\'re in Google\'s approval process. Your data stays safe.</small></li>' +
      '<li>Tick <b>Select all</b> → <b>Continue</b>. Done ✅</li>' +
      '</ol>' +
      '<a class="ailcal-btn" href="' + esc(j.connect_url) + '">' + ICON + ' Connect Google Calendar</a>' +
      '<span class="ailcal-sub">We only see when you\'re busy or free — never your other events. Disconnect anytime.</span></div>';
  }

  window.AILCalendarCard = {
    mount: function (el, opts) {
      if (!el || !opts || !opts.token) return;
      addCss();
      var url = '/api/calendar?action=mylink' + (opts.slug ? '&slug=' + encodeURIComponent(opts.slug) : '');
      fetch(url, { headers: { Authorization: 'Bearer ' + opts.token } })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) { if (j && j.connect_url) render(el, j); })
        .catch(function () {});
    },
  };
})();
