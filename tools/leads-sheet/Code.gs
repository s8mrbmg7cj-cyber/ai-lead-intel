// Lives inside the Google Sheet that Meta fills with Facebook form leads.
// Every minute it sends any NEW row to aileadintel.com, which emails the lead
// and alerts Andrew. Run setup() once. Rows already in the sheet are skipped.

const URL_ = 'https://aileadintel.com/api/new-lead?action=intake';

function setup() {
  const p = PropertiesService.getScriptProperties();
  rows_().forEach((r) => p.setProperty('seen_' + r.lead_id, 'old'));
  ScriptApp.getProjectTriggers().forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('checkLeads').timeBased().everyMinutes(1).create();
  Logger.log('On. Old rows skipped: ' + rows_().length);
}

function checkLeads() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    const p = PropertiesService.getScriptProperties(), seen = p.getProperties(), bad = [];
    rows_().filter((r) => !seen['seen_' + r.lead_id]).forEach((r) => {
      const res = send_(r), code = res.getResponseCode();
      // 200 = done (or already done). 422 = no usable phone/email, never will be.
      if (code === 200 || code === 422) p.setProperty('seen_' + r.lead_id, String(code));
      else bad.push(code); // tried again next minute; the server never sends twice
    });
    if (bad.length) throw new Error('Lead follow-up failed, will retry. Codes: ' + bad.join(', '));
  } finally { lock.releaseLock(); }
}

// Shows this project's id, which the server must be told to trust. Sends no lead.
function showId() { Logger.log(send_({}).getContentText()); }

function send_(body) {
  return UrlFetchApp.fetch(URL_, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(body), muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + ScriptApp.getIdentityToken() },
  });
}

function rows_() {
  const out = [];
  SpreadsheetApp.getActiveSpreadsheet().getSheets().forEach((sh) => {
    const v = sh.getDataRange().getDisplayValues();
    if (v.length < 2) return;
    const h = v[0].map((x) => x.toLowerCase().replace(/[^a-z0-9]+/g, '_'));
    const col = (...names) => { for (const n of names) { let i = h.indexOf(n); if (i < 0) i = h.findIndex((x) => x.includes(n)); if (i >= 0) return i; } return -1; };
    const c = { lead_id: h.indexOf('id') >= 0 ? h.indexOf('id') : h.indexOf('lead_id'), name: col('full_name', 'first_name'), phone: col('phone'), email: col('email'), website: col('website'), missed_calls: col('how_many_calls', 'miss'), business_name: col('company_name', 'business_name'), trade: col('trade', 'kind_of_work', 'what_do_you_do') };
    if (c.lead_id < 0 || (c.phone < 0 && c.email < 0)) return; // not a leads tab
    v.slice(1).forEach((r) => {
      const o = {};
      Object.keys(c).forEach((k) => { o[k] = c[k] >= 0 ? r[c[k]].trim() : ''; });
      if (/test lead/i.test(r.join(' '))) o.test = true;
      if (o.lead_id) out.push(o);
    });
  });
  return out;
}
