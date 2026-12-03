// Every phone box on the page: adds the dashes as you type (406-555-0142) and stops at 10 digits.
// A leading 1 or +1 is dropped, since US area codes never start with 1.
document.addEventListener('input', (e) => {
  const el = e.target;
  if (!el || el.type !== 'tel') return;
  const raw = el.value, at = el.selectionStart ?? raw.length;
  let d = raw.replace(/\D/g, ''), n = raw.slice(0, at).replace(/\D/g, '').length;
  if (d[0] === '1') { d = d.slice(1); n = Math.max(0, n - 1); }
  // The box is full: ignore the new digit instead of pushing the last one off.
  if (d.length === 11 && n && /^insert(Text|CompositionText)$/.test(e.inputType || '')) { d = d.slice(0, n - 1) + d.slice(n); n--; }
  d = d.slice(0, 10); n = Math.min(n, d.length);
  const out = [d.slice(0, 3), d.slice(3, 6), d.slice(6)].filter(Boolean).join('-');
  if (out === raw) return;
  el.value = out;
  const pos = n + (n > 3) + (n > 6);
  if (document.activeElement === el) el.setSelectionRange(pos, pos);
}, true);
