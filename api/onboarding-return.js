// api/onboarding-return.js
// Stripe sends customers here after a completed Checkout Session (success_url).
// Looks up client, marks paid, sends the setup email (Pro), then redirects:
//   - Pro     → /create-password → /setup
//   - Starter → /create-password → /confirmation  (auto-provisioned here)
//
// STARTER AUTO-PROVISION: Starter never visits /setup, so this handler also
// provisions the Starter client (number + AI assistant) on a confident paid
// match, then emails them their new number with forwarding instructions.
// A one-time lock column (provision_requested_at) + provision's own
// idempotency guarantee a client is only ever provisioned once, even though
// stripe-webhook.js carries the same hook as a backup.
//
// The Stripe success_url embeds ?slug=<client_slug>&session_id=<id>. We match
// on the slug (confident) and look the session up on Stripe to record the real
// subscription id.
import { connectUrl } from "../lib/calendar-booking.js";
export const config = { maxDuration: 30 };

// Look up the Checkout Session on Stripe. Returns the session object or null.
//
// This is the ONLY thing that proves the visitor actually paid. The ?slug=
// parameter is attacker-controlled — it is just a business name in the URL —
// so it can identify WHICH client to activate, but it can never be the
// evidence that a payment happened.
async function fetchCheckoutSession(sessionId) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key || !sessionId) return null;
  try {
    const r = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (!r.ok) return null;
    return await r.json().catch(() => null);
  } catch (_) { return null; }
}

/**
 * True only when this session really completed AND belongs to this client.
 * A free-trial checkout reports payment_status 'no_payment_required', so the
 * test is on completion, not on money having moved yet.
 */
function sessionProvesPayment(session, slug) {
  if (!session || !session.id) return false;
  const paid = session.payment_status === "paid"
    || session.payment_status === "no_payment_required"
    || session.status === "complete";
  if (!paid) return false;
  const owner = String(
    session.client_reference_id || (session.metadata && session.metadata.client_slug) || ""
  ).toLowerCase();
  // If the session names a client, it must be THIS one — otherwise someone
  // could replay their own valid session id against another business's slug.
  if (owner && slug) return owner === String(slug).toLowerCase();
  return !!owner || !slug;
}

export default async function handler(req, res) {
  console.log("[stripe-return] hit:", { query: req.query });
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SECRET_KEY;
  const baseUrl = "https://aileadintel.com";
  // Stripe adds ?session_id=<cs_...>. Resolve it to the real subscription id so
  // we store the same identifier the webhook will match on. Fall back to any
  // legacy subscription_id param for safety.
  const sessionId = (req.query.session_id || "").toString();
  let subscriptionId = (req.query.subscription_id || "").toString();
  const session = sessionId ? await fetchCheckoutSession(sessionId) : null;
  if (!subscriptionId && session) {
    subscriptionId = typeof session.subscription === "string"
      ? session.subscription
      : (session.subscription && session.subscription.id) || "";
  }
  // We control the success_url, so we embed ?slug=<client_slug>.
  // Also accept ?custom_id= for backward-compat.
  const customIdFromQuery = (req.query.slug || req.query.custom_id || "").toString();
  let client = null;
  let matchedBy = null;   // 'custom_id' | 'subscription_id' | 'fallback'
  if (supabaseUrl && supabaseKey) {
    const headers = { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` };
    // 1. Try custom_id (slug) — set by PayPal redirect URL in onboarding-submit.js
    if (customIdFromQuery) {
      try {
        const r = await fetch(
          `${supabaseUrl}/rest/v1/clients?client_slug=eq.${encodeURIComponent(customIdFromQuery)}&select=*&limit=1`,
          { headers }
        );
        if (r.ok) {
          const rows = await r.json().catch(() => []);
          if (rows[0]) { client = rows[0]; matchedBy = "custom_id"; }
        }
      } catch (e) {
        console.warn("[stripe-return] custom_id lookup:", e.message);
      }
    }
    // 2. Try subscription_id
    if (!client && subscriptionId) {
      try {
        const r = await fetch(
          `${supabaseUrl}/rest/v1/clients?payment_external_id=eq.${encodeURIComponent(subscriptionId)}&select=*&limit=1`,
          { headers }
        );
        if (r.ok) {
          const rows = await r.json().catch(() => []);
          if (rows[0]) { client = rows[0]; matchedBy = "subscription_id"; }
        }
      } catch (e) {
        console.warn("[stripe-return] sub_id lookup:", e.message);
      }
    }
    // 3. Fallback — most recent unpaid (a GUESS — we won't email on this match)
    if (!client) {
      try {
        const r = await fetch(
          `${supabaseUrl}/rest/v1/clients?payment_status=eq.unpaid&select=*&order=created_at.desc&limit=1`,
          { headers }
        );
        if (r.ok) {
          const rows = await r.json().catch(() => []);
          if (rows[0]) { client = rows[0]; matchedBy = "fallback"; }
        }
      } catch (e) {
        console.warn("[stripe-return] fallback lookup:", e.message);
      }
    }
    console.log("[stripe-return] client match:", { matchedBy, slug: client?.client_slug, plan: client?.plan });

    // A confident match needs BOTH:
    //   1. we know which client this is (slug or subscription id, not the
    //      "most recent unpaid" guess), and
    //   2. Stripe itself confirms a completed session for that client.
    //
    // Requirement 2 is the important one. Without it this endpoint was a plain
    // unauthenticated GET that marked any business paid + active — and
    // auto-provisioned a real phone number and AI assistant — for anyone who
    // typed ?slug=<business-name>. The Stripe webhook independently marks
    // customers paid, so a genuine payment is never lost by being strict here.
    const identified = matchedBy === "custom_id" || matchedBy === "subscription_id";
    const paymentVerified = sessionProvesPayment(session, client?.client_slug || customIdFromQuery);
    const confidentMatch = identified && paymentVerified;

    if (identified && !paymentVerified) {
      console.warn("[stripe-return] REFUSED to activate — no verified Stripe session", {
        slug: client?.client_slug, hasSessionId: !!sessionId, sessionStatus: session?.status || null,
      });
    }
    const planLower = (client?.plan || "").toLowerCase();

    // Mark client paid + active on a confident match — do NOT require a
    // subscription id here (a free-trial Checkout returns before any charge, so
    // the sub id may still be resolving; the webhook records/refreshes it).
    if (client && confidentMatch) {
      try {
        const patchBody = {
          payment_pending: false,
          payment_status: "paid",
          paid_at: new Date().toISOString(),
          status: "active",
        };
        if (subscriptionId) patchBody.payment_external_id = subscriptionId;  // record it when present
        await fetch(`${supabaseUrl}/rest/v1/clients?id=eq.${client.id}`, {
          method: "PATCH",
          headers: { ...headers, "Content-Type": "application/json", Prefer: "return=minimal" },
          body: JSON.stringify(patchBody),
        });
        console.log("[stripe-return] ✅ marked client paid:", client.client_slug, "(sub_id:", subscriptionId || "none", ")");
      } catch (e) {
        console.error("[stripe-return] update failed:", e.message);
      }
    } else {
      console.log("[stripe-return] NOT marking paid:", { confidentMatch, matchedBy });
    }

    // ── SETUP EMAIL (Pro only) ──
    // Same confident-match rule. send-setup-email dedups on double-return.
    if (client && client.client_slug && confidentMatch && planLower === "pro") {
      console.log("[stripe-return] → triggering setup email for", client.client_slug);
      try {
        const er = await fetch(`${baseUrl}/api/send-setup-email`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-internal-secret": process.env.SUPABASE_WEBHOOK_SECRET || "",
          },
          body: JSON.stringify({ client_slug: client.client_slug }),
        });
        const t = await er.text().catch(() => "");
        if (er.ok) {
          console.log("[stripe-return] ✅ setup email triggered:", t.slice(0, 200));
        } else {
          console.error("[stripe-return] ⚠️ setup email failed:", er.status, t.slice(0, 300));
        }
      } catch (e) {
        console.error("[stripe-return] ⚠️ setup email trigger error:", e.message);
      }
    } else {
      console.log("[stripe-return] setup email NOT triggered:", { confidentMatch, plan: planLower, hasSlug: !!client?.client_slug });
    }

    // ── STARTER AUTO-PROVISION ──
    // Starter never visits /setup, so provision the number + AI right here on
    // a confident paid match, then email the customer their number.
    // 2026-11-30: all plans (every signup is "pro" now) go live on payment.
    if (client && client.client_slug && confidentMatch) {
      try {
        await autoProvisionStarter(client, supabaseUrl, headers, baseUrl);
      } catch (e) {
        console.error("[stripe-return] auto-provision error:", e.message);
      }
    }
  }
  // Build redirect params (kept for both flows)
  const params = new URLSearchParams();
  const plan = (client?.plan || "starter").toLowerCase();
  params.set("plan", plan);
  params.set("slug", client?.client_slug || "");
  params.set("business", client?.business_name || "");
  if (client?.notify_email) params.set("email", client.notify_email);
  if (client?.report_frequency) params.set("freq", client.report_frequency);
  if (client?.report_email) params.set("report_email", client.report_email);
  if (subscriptionId) params.set("stripe_sub", subscriptionId);
  // We reach this URL only after a completed Checkout, and a confident slug
  // match already marked the client paid — so report paid on that, not on
  // whether the (trial-delayed) subscription id resolved in time.
  const confident = matchedBy === "custom_id" || matchedBy === "subscription_id";
  params.set("paid", confident ? "1" : "0");
  // PLAN-BASED ROUTING — both plans now create a login (so /account and the
  // self-service cancel button work for everyone). create-password reads the
  // ?plan param and routes Starter on to /confirmation, Pro to /setup.
  const redirectPath = "/create-password";
  const redirectUrl = `${baseUrl}${redirectPath}?${params.toString()}`;
  console.log("[stripe-return] plan:", plan, "→ 302:", redirectUrl);
  res.writeHead(302, { Location: redirectUrl });
  res.end();
}

// ── Starter auto-provision ──
// 1) Take a one-time lock (provision_requested_at) so only ONE of
//    onboarding-return / paypal-webhook ever provisions this client.
// 2) Call /api/provision server-to-server with x-internal-secret.
// 3) On success: email the customer their AI's number + forwarding steps.
//    On failure: urgently alert the owner so they can fix it by hand.
async function autoProvisionStarter(client, supabaseUrl, sbAuthHeaders, baseUrl) {
  const secret = process.env.SUPABASE_WEBHOOK_SECRET || "";
  if (!secret) {
    console.error("[stripe-return] SUPABASE_WEBHOOK_SECRET missing — cannot auto-provision");
    await alertOwnerStarterProblem(
      `URGENT: Starter client ${client.business_name || client.client_slug} PAID but auto-provision could not run — the SUPABASE_WEBHOOK_SECRET environment variable is missing in Vercel. Add it, then set this client up manually.`
    );
    return;
  }
  if (client.twilio_number && client.vapi_phone_number_id) {
    console.log("[stripe-return] already provisioned:", client.client_slug);
    return;
  }

  // One-time lock: this PATCH only matches while provision_requested_at IS NULL,
  // so exactly one caller can win it.
  try {
    const r = await fetch(
      `${supabaseUrl}/rest/v1/clients?id=eq.${client.id}&provision_requested_at=is.null`,
      {
        method: "PATCH",
        headers: { ...sbAuthHeaders, "Content-Type": "application/json", Prefer: "return=representation" },
        body: JSON.stringify({ provision_requested_at: new Date().toISOString() }),
      }
    );
    const rows = await r.json().catch(() => []);
    if (!r.ok) {
      const detail = JSON.stringify(rows).slice(0, 250);
      console.error("[stripe-return] provision lock PATCH failed:", r.status, detail);
      await alertOwnerStarterProblem(
        `URGENT: Starter client ${client.business_name || client.client_slug} PAID but the provision lock failed (${r.status}: ${detail}). ` +
        `If this mentions provision_requested_at, run this in Supabase: alter table clients add column if not exists provision_requested_at timestamptz; ` +
        `Then set this client up manually.`
      );
      return;
    }
    if (!Array.isArray(rows) || rows.length === 0) {
      console.log("[stripe-return] provision lock not acquired (already started elsewhere) —", client.client_slug);
      return;
    }
  } catch (e) {
    console.error("[stripe-return] provision lock error:", e.message);
    await alertOwnerStarterProblem(
      `URGENT: Starter client ${client.business_name || client.client_slug} PAID but the provision lock threw an error (${e.message}). Set them up manually.`
    );
    return;
  }

  let result = null;
  try {
    const pr = await fetch(`${baseUrl}/api/provision`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-secret": secret },
      body: JSON.stringify({ client_slug: client.client_slug }),
    });
    result = await pr.json().catch(() => ({}));
    if (!pr.ok) console.error("[stripe-return] provision failed:", pr.status, JSON.stringify(result).slice(0, 300));
  } catch (e) {
    console.error("[stripe-return] provision call threw:", e.message);
  }

  const number = result && result.number;
  if (number) {
    console.log("[stripe-return] ✅ starter provisioned:", client.client_slug, number);
    await sendStarterLiveEmail(client, number);
    // Tell Andrew it worked, so he can test-call the new client right away.
    await alertOwnerStarterProblem(`NEW CLIENT LIVE: ${client.business_name || client.client_slug} paid and their AI is on ${number}. Test-call it now. Calendar connect link for them: ${connectUrl(client.client_slug || '')}`, "New client live");
  } else {
    await alertOwnerStarterProblem(
      `URGENT: Starter client ${client.business_name || client.client_slug} PAID but auto-provisioning FAILED` +
      ` (${(result && result.error) || "unknown error"}). Set them up manually ASAP.`
    );
  }
}

// Email the Starter customer their live AI number + how to forward to it.
async function sendStarterLiveEmail(client, number) {
  const key = process.env.RESEND_API_KEY;
  const to = client.notify_email;
  if (!key || !to) {
    console.warn("[stripe-return] starter live email skipped (missing RESEND_API_KEY or notify_email)");
    return;
  }
  const pretty = String(number).replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3");
  const digits = String(number).replace(/[^\d]/g, "").replace(/^1/, "");
  try {
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "AI Lead Intel <hello@aileadintel.com>",
        to: [to],
        subject: `Your AI receptionist is live — your number is ${pretty}`,
        text: [
          `Great news — your AI receptionist for ${client.business_name || 'your business'} is live and answering calls right now.`,
          ``,
          `YOUR AI'S NUMBER: ${pretty}`,
          `Save it in your phone as "AI Receptionist" — when a lead comes in, that number calls you and reads you the lead.`,
          ``,
          `3 QUICK STEPS`,
          ``,
          `STEP 1 — Test it (30 seconds)`,
          `Call ${pretty} and pretend to be a customer. When you hang up, your phone rings with the lead and a full summary lands in this inbox.`,
          ``,
          `STEP 2 — Send your calls to the AI (2 minutes)`,
          `From your business phone, dial the code for your carrier and press call:`,
          `- Verizon, US Cellular & most landlines: *72${digits}   (turn off later: *73)`,
          `- AT&T: *21*${digits}#   (turn off later: #21#)`,
          `- T-Mobile, Metro, Mint: **21*${digits}#   (turn off later: ##21#)`,
          `- Internet phone (Spectrum, Xfinity, RingCentral…): turn on call forwarding in your provider's app.`,
          `Then call your business number from another phone — your AI should answer.`,
          `(Or skip this and just use ${pretty} as your business number on Google, your website and your cards.)`,
          ``,
          `STEP 3 — Let the AI book jobs on your calendar (optional, 1 minute)`,
          `1. Open this link: ${connectUrl(client.client_slug || '')}`,
          `2. Pick your Google account.`,
          `3. If Google says "hasn't verified this app", tap Advanced → Go to aileadintel.com (normal — we're in Google's approval process).`,
          `4. Tick "Select all" → Continue. Done.`,
          `Your AI then offers callers your open times (Mon–Fri 8am–5pm) and puts each job on your calendar with the customer's name, number and address.`,
          ``,
          `Manage or cancel your subscription anytime at: https://aileadintel.com/account`,
          `(First time? Create your login here: https://aileadintel.com/create-password?plan=${(client.plan || "starter").toLowerCase()}&slug=${client.client_slug || ""}&email=${encodeURIComponent(to)})`,
          ``,
          `Questions or want a hand? Just reply to this email.`,
          ``,
          `— AI Lead Intel`,
        ].join("\n"),
      }),
    });
    console.log("[stripe-return] ✅ starter live email sent to", to);
  } catch (e) {
    console.error("[stripe-return] starter live email failed:", e.message);
  }
}

// Urgent owner alert (push + email) when a paid Starter could not be provisioned.
async function alertOwnerStarterProblem(message, subject) {
  const topic = process.env.NTFY_TOPIC;
  if (topic) {
    try {
      await fetch(`https://ntfy.sh/${topic}`, {
        method: "POST",
        headers: { Title: subject || "Starter provisioning problem", Priority: "urgent", Tags: "rotating_light" },
        body: message,
      });
    } catch (e) { console.error("[stripe-return] ntfy alert failed:", e.message); }
  }
  const key = process.env.RESEND_API_KEY;
  const to = process.env.NOTIFY_EMAIL;
  if (key && to) {
    try {
      await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: "AI Lead Intel <hello@aileadintel.com>",
          to: [to],
          subject: subject || "URGENT: Starter provisioning failed",
          text: message,
        }),
      });
    } catch (e) { console.error("[stripe-return] alert email failed:", e.message); }
  }
}
