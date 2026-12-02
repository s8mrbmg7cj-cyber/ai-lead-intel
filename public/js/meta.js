// Tells Meta when someone opens the ad page, starts a free week (Lead) and finishes the
// card page (StartTrial), so the ads can find more people like them. Nothing they type is sent:
// autoConfig is off, which stops Meta reading buttons and form boxes by itself.
const PIXEL = '3342430225956397';
let on = false;
export function track(name, params, id) {
  if (!/^\d+$/.test(PIXEL) || !/(^|\.)aileadintel\.com$/.test(location.hostname)) return;
  if (navigator.globalPrivacyControl) return; // their browser asks sites not to share
  try {
    if (!on) {
      on = true;
      !function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');
      window.fbq('set', 'autoConfig', false, PIXEL);
      window.fbq('init', PIXEL);
    }
    window.fbq('track', name, params || {}, id ? { eventID: id } : undefined);
  } catch (e) {}
}
