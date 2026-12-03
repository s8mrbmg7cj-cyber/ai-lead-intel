// api/onboarding-submit.js
import { realPhone, BAD_PHONE } from "../lib/real-phone.js";
import crypto from "crypto";
import { rateLimit, getClientIp } from '../lib/rate-limit.js';
import { Resend } from "resend";
import { createCheckoutRedirect } from '../lib/stripe-checkout.js';
import { readQuick, quickConfig, tradeKey, NO_NAME } from '../lib/quick-setup.js';
import { okStart, okPhone, getLead, processSiteLead } from '../lib/fb-lead.js';
const NTFY_TOPIC = process.env.NTFY_TOPIC || "mcr-leads-andrew-2025";
// MUST match the prices advertised on public/index.html and public/onboarding.html
// AND the Stripe prices pointed at by STRIPE_STARTER_PRICE_ID / STRIPE_PRO_PRICE_ID.
// This value is only what we RECORD; Stripe charges whatever the price id says.
const PLAN_PRICING = { starter: { amount: 79.00 }, pro: { amount: 79.00 } };   // single plan since Nov 2026
const INDUSTRY_LABELS = { self_storage: "Self Storage", hvac: "HVAC", plumbing: "Plumbing", electrician: "Electrician", landscaping: "Landscaping / Lawn Care", auto_detailing: "Auto Detailing", auto_repair: "Auto Repair", salon: "Salon / Spa", pest_control: "Pest Control", cleaning: "Cleaning Services", roofing: "Roofing", locksmith: "Locksmith", real_estate: "Real Estate", dental: "Dental / Medical", other: "Other" };
const PERSONALITY_LABELS = { warm: "Warm & Conversational — friendly, approachable, talks like a real person", professional: "Professional — polished, corporate, formal", direct: "Direct — efficient, to-the-point, no fluff" };
const PRICING_LABELS = { yes_specific: "Give exact prices when asked", yes_ranges: "Give price ranges only — never exact figures", no_quote: "Never quote prices — say 'I'll have someone send you a quote'", no_transfer: "Never quote prices — transfer pricing questions to the owner" };
const TOPIC_LABELS = { new_customer: "New customer / booking", payments: "Payments / billing", support: "Customer support", other: "Other" };
const VALID_STATUSES = new Set(["pending", "active", "paused"]);
const EMERGENCY_GUIDANCE = {
  plumbing: "If the caller mentions active flooding, a burst pipe, no water shut-off, or a gas leak, calmly say: 'This sounds urgent — please call 911 or your local emergency line right now. We'll follow up as soon as we receive your message.' Then capture their name and number.",
  hvac: "If the caller mentions no heat or AC in extreme weather, a gas smell, or carbon monoxide concerns, calmly say: 'Please contact 911 or your gas company right away if you smell gas. We'll be in touch as soon as we get your message.' Capture their name and number.",
  electrician: "If the caller mentions sparks, exposed wires, a burning smell, or smoke, calmly say: 'Please call 911 right away if there's smoke or fire. We'll respond as soon as we receive your message.' Then capture their info.",
  self_storage: "If the caller says they've been locked in, locked out after hours, or there's a security issue, direct them to local non-emergency services first. Capture their name, unit number, and callback number.",
  locksmith: "If the caller says they're locked in somewhere unsafe or in danger, direct them to 911 first. For standard lockouts, capture their location and callback number and let them know someone will respond quickly.",
  roofing: "If the caller mentions an active leak causing damage, structural failure, or a downed power line, direct them to 911 or their insurance carrier first. Capture their info for a fast follow-up.",
  pest_control: "If the caller mentions a venomous animal or serious health hazard, direct them to local animal control or 911. For routine pest issues, capture their info and urgency level.",
  auto_repair: "If the caller says their vehicle is unsafe to drive or they're stranded, direct them to roadside assistance or 911. For routine issues, capture vehicle info, location, and urgency.",
  dental: "If the caller mentions severe bleeding, swelling, or trauma, direct them to their nearest emergency room. Capture their info for follow-up.",
  real_estate: "If the caller mentions a safety or security emergency at a property, direct them to 911 first. Capture property address and their callback info.",
  cleaning: "If there's a serious safety concern at the property, direct the caller to 911 or building management first. Capture their info for follow-up.",
  salon: "If the caller mentions a serious allergic reaction or injury, direct them to 911. Capture their info for follow-up.",
  auto_detailing: "If there's a serious safety concern, direct the caller to 911 first. Capture their info for follow-up.",
  landscaping: "If the caller mentions a downed power line, gas leak, or injury, direct them to 911 first. Capture info for follow-up.",
  other: "If the caller mentions any urgent or unsafe situation, direct them to contact emergency services right away. Capture their name and callback number for follow-up.",
};
function escapeHtml(value) { return String(value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;"); }
function normalizeData(data) {
  return {
    business_name: data.business_name || data.business?.name || "",
    industry: data.industry || data.business?.industry || "",
    business_phone: data.business_phone || data.business?.phone || "",
    transfer_primary: data.transfer_primary || data.callHandling?.forwardNumber || "",
    transfer_backup: data.transfer_backup || data.callHandling?.backupNumber || "",
    notify_email: data.notify_email || data.callHandling?.voicemailEmail || "",
    transfer_hours: data.transfer_hours || data.hours?.transferHours || "",
    sms_consent: Boolean(data.sms_consent),
    topics: data.topics || data.callReasons?.selected || [],
    booking_link: data.booking_link || data.links?.booking || "",
    payment_link: data.payment_link || data.links?.payment || "",
    website: data.website || data.business?.website || data.links?.info || "",
    personality: data.personality || data.tone?.selected || "",
    pricing_rule: data.pricing_rule || "",
    pricing_examples: data.pricing_examples || "",
    notes: data.notes || "",
    services_offered: data.services_offered || "",
    service_area: data.service_area || "",
    offer_urgent_transfer: data.offer_urgent_transfer || "",
    plan: "pro",   // Nov 2026: single $79/mo plan — every client gets the full feature set (internal key "pro")
    client_slug_from_form: data.client_slug || "",
    report_frequency: data.report_frequency || "",
    report_email: data.report_email || "",
    raw_data: data,
    // The short /turn-on form. Its answers are cleaned in lib/quick-setup.js.
    quick: data.flow === "quick" ? readQuick(data) : null,
  };
}
function slugifyBase(businessName) {
  return String(businessName || "client").toLowerCase().trim().replace(/[^a-z0-9\s-]/g, "").replace(/\s+/g, "-").replace(/-+/g, "-").slice(0, 50) || "client";
}
async function isSlugTaken(slug, supabaseUrl, supabaseKey) {
  try {
    const r = await fetch(`${supabaseUrl}/rest/v1/clients?client_slug=eq.${encodeURIComponent(slug)}&select=id&limit=1`, { headers: { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` } });
    if (!r.ok) return false;
    const rows = await r.json();
    return Array.isArray(rows) && rows.length > 0;
  } catch (_) { return false; }
}
async function resolveSlug(data, supabaseUrl, supabaseKey) {
  // The form slugifies before posting, but this must not depend on that. The
  // old code only *stripped* illegal characters, so a value that arrived
  // unslugified lost its spaces instead of gaining hyphens — "Landscape Ads AI"
  // became "landscapeadsai". That slug is permanent: it's the dashboard URL and
  // the seed for the client's ntfy topic, both of which the customer sees.
  let base = slugifyBase(data.client_slug_from_form);
  if (base === "client") base = slugifyBase(data.business_name);
  const taken = await isSlugTaken(base, supabaseUrl, supabaseKey);
  if (!taken) return base;
  return `${base}-${Math.random().toString(36).slice(2, 6)}`;
}
function parseUrgentTransfer(value) { if (value === "yes") return true; if (value === "no") return false; return null; }
function safeStatus(value) { if (typeof value === "string" && VALID_STATUSES.has(value.toLowerCase())) return value.toLowerCase(); return "pending"; }
function generateAiConfig(data) {
  const businessName = data.business_name || "the business";
  const industryLabel = INDUSTRY_LABELS[data.industry] || data.industry || "service business";
  const personalityLabel = PERSONALITY_LABELS[data.personality] || "warm and friendly";
  const pricingRuleLabel = PRICING_LABELS[data.pricing_rule] || "transfer pricing questions to the owner";
  const services = (data.services_offered || "").trim();
  const serviceArea = (data.service_area || "").trim();
  const hours = (data.transfer_hours || "regular business hours").trim();
  const transferPrimary = (data.transfer_primary || "").trim();
  const transferBackup = (data.transfer_backup || "").trim();
  const pricingExamples = (data.pricing_examples || "").trim();
  const notes = (data.notes || "").trim();
  const topicsList = Array.isArray(data.topics) ? data.topics.map(t => TOPIC_LABELS[t] || t).filter(Boolean) : [];
  const offerUrgent = data.offer_urgent_transfer === "yes";
  const emergencyGuidance = EMERGENCY_GUIDANCE[data.industry] || EMERGENCY_GUIDANCE.other;
  let ai_greeting;
  if (data.personality === "professional") ai_greeting = `Thank you for calling ${businessName}. How may I assist you?`;
  else if (data.personality === "direct") ai_greeting = `Thanks for calling ${businessName}. How can I help?`;
  else ai_greeting = `Thanks for calling ${businessName}. How can I help you today?`;
  const ai_personality = personalityLabel;
  const transferLines = [];
  transferLines.push(`Business hours: ${hours}.`);
  if (transferPrimary) transferLines.push(`Primary transfer: ${transferPrimary}.`);
  if (transferBackup) transferLines.push(`Backup transfer: ${transferBackup}.`);
  transferLines.push(`Only transfer when the caller explicitly asks to speak to someone, or for a confirmed emergency.`);
  if (offerUrgent) {
    transferLines.push(`Emergency transfers: If a caller mentions an emergency, follow the emergency guidance below. After acknowledging and giving safety instructions, ask if they'd like to be connected with someone immediately. Only transfer if they confirm yes.`);
  } else {
    transferLines.push(`Emergency handling: Follow the emergency guidance below. Do NOT transfer. Capture their info thoroughly and notify the owner.`);
  }
  const transfer_behavior = transferLines.join(" ");
  const servicesParts = [`${businessName} is a ${industryLabel.toLowerCase()} business.`];
  if (services) servicesParts.push(`Services: ${services}.`);
  if (serviceArea) servicesParts.push(`Service area: ${serviceArea}.`);
  const services_summary = servicesParts.join(" ");
  const faqParts = [`Pricing rule: ${pricingRuleLabel}.`];
  if (pricingExamples) faqParts.push(`Known prices:\n${pricingExamples}`);
  if (topicsList.length) faqParts.push(`Common reasons people call: ${topicsList.join(", ")}.`);
  if (notes) faqParts.push(`Notes from the owner: ${notes}`);
  const faq_summary = faqParts.join("\n\n");
  const promptLines = [];
  promptLines.push(`You are the AI receptionist for ${businessName}, a ${industryLabel.toLowerCase()} business.`);
  promptLines.push("");
  promptLines.push(`# OPENING`);
  promptLines.push(`Greeting: "${ai_greeting}"`);
  promptLines.push("");
  promptLines.push(`# PERSONALITY`);
  promptLines.push(ai_personality);
  promptLines.push("");
  promptLines.push(`# BUSINESS DETAILS`);
  if (services) promptLines.push(`Services offered: ${services}`);
  if (serviceArea) {
    promptLines.push(`Service area (where the business is based and primarily works): ${serviceArea}`);
    promptLines.push(`IMPORTANT: never turn a caller away based on their location. Always take the caller's details on every call, even if they seem to be outside the service area. If a caller's location sounds outside or far from the area, do NOT refuse and do NOT tell them to call someone else — instead, warmly say something like "Let me take your details and have the team confirm we can reach you," then capture the lead normally and note their location. The business owner decides which jobs to take; your only job is to capture every potential customer.`);
  }
  promptLines.push(`Hours: ${hours}`);
  promptLines.push("");
  promptLines.push(`# WHAT TO COLLECT ON EVERY CALL`);
  promptLines.push(`- Caller's full name`);
  promptLines.push(`- Best callback number`);
  promptLines.push(`- What they need (service, issue, or question)`);
  promptLines.push(`- Urgency level`);
  promptLines.push(`- Address or location if relevant`);
  promptLines.push("");
  promptLines.push(`# PRICING POLICY`);
  promptLines.push(pricingRuleLabel);
  if (pricingExamples) { promptLines.push(""); promptLines.push(`Known prices you may reference:`); promptLines.push(pricingExamples); }
  promptLines.push("");
  promptLines.push(`# CALL TRANSFER RULES`);
  promptLines.push(transfer_behavior);
  promptLines.push("");
  promptLines.push(`# EMERGENCY HANDLING`);
  promptLines.push(emergencyGuidance);
  promptLines.push("");
  if (topicsList.length) { promptLines.push(`# COMMON CALL REASONS`); promptLines.push(`Be ready for: ${topicsList.join(", ")}`); promptLines.push(""); }
  if (notes) { promptLines.push(`# IMPORTANT NOTES FROM THE OWNER`); promptLines.push(notes); promptLines.push(""); }
  promptLines.push(`# HARD RULES`);
  promptLines.push(`- Never invent prices, services, or hours.`);
  promptLines.push(`- Never promise something the business hasn't confirmed it offers.`);
  promptLines.push(`- For emergencies, always direct the caller to emergency services first.`);
  promptLines.push(`- If unsure, capture the info and promise a callback. Don't guess.`);
  promptLines.push(`- Stay in character as ${businessName}'s receptionist.`);
  promptLines.push(`- Keep responses short and natural — like a real person.`);
  promptLines.push(`- Confirm contact info before ending the call.`);
  promptLines.push(`- Never offer or agree to text, email, or send anything (links, payment links, booking links, confirmations). You cannot send messages. If a caller asks you to text or send something, say someone from the team will call them back instead.`);
  return { ai_prompt: promptLines.join("\n"), ai_greeting, ai_personality, transfer_behavior, services_summary, faq_summary };
}
async function saveOnboardingToSupabase(data, supabaseUrl, supabaseKey) {
  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/client_onboarding`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}`, Prefer: "return=representation" },
      body: JSON.stringify({
        business_name: data.business_name, industry: data.industry, business_phone: data.business_phone,
        forward_number: data.transfer_primary, backup_number: data.transfer_backup,
        voicemail_email: data.notify_email, transfer_hours: data.transfer_hours,
        call_reasons: data.topics, payment_link: data.payment_link, booking_link: data.booking_link,
        info_link: data.website, tone: data.personality, notes: data.notes,
        services_offered: data.services_offered, service_area: data.service_area,
        offer_urgent_transfer: parseUrgentTransfer(data.offer_urgent_transfer) === true,   // column is NOT NULL
        status: "new", raw_data: data.raw_data,
      }),
    });
    if (!res.ok) { const t = await res.text().catch(() => ""); console.error("[onboarding] onboarding insert failed:", res.status, t); return null; }
    const rows = await res.json().catch(() => []);
    return rows && rows[0] ? rows[0].id : null;
  } catch (e) { console.error("[onboarding] onboarding EXC:", e.message); return null; }
}
async function createClientRow(data, onboardingId, finalSlug, supabaseUrl, supabaseKey) {
  const phoneNumber = data.business_phone || null;
  const pricing = PLAN_PRICING[data.plan] || PLAN_PRICING.starter;
  const urgentBool = parseUrgentTransfer(data.offer_urgent_transfer) === true;   // NOT NULL column: unanswered = false, never null
  const quick = data.quick ? quickConfig(data.quick) : null;
  const aiConfig = quick || generateAiConfig(data);
  console.log("[onboarding] AI prompt generated:", aiConfig.ai_prompt.length, "chars");
  const adminNotes = [
    `Industry: ${data.industry || "—"}`, `Forward: ${data.transfer_primary || "—"}`,
    data.transfer_backup ? `Backup: ${data.transfer_backup}` : null,
    `Hours: ${data.transfer_hours || "—"}`, `Personality: ${data.personality || "—"}`,
    `Pricing rule: ${data.pricing_rule || "—"}`,
    data.services_offered ? `Services: ${data.services_offered}` : null,
    data.service_area ? `Area: ${data.service_area}` : null,
    urgentBool !== null ? `Urgent transfer: ${urgentBool ? "Yes" : "No"}` : null,
    data.topics && data.topics.length ? `Topics: ${data.topics.join(", ")}` : null,
  ].filter(Boolean).join("\n");
  const writeHeaders = { "Content-Type": "application/json", apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}`, Prefer: "return=representation" };
  const readHeaders = { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` };
  // Re-submitting the form should update the row you already started — but ONLY
  // if that row is still an unfinished signup. The onboarding form is public and
  // unauthenticated, so matching on business phone alone let anyone who knew a
  // customer's number overwrite their business name, slug, notify_email and AI
  // prompt, and knock their status back to "pending". A row that has been paid
  // for or claimed by a login is off limits — we insert a fresh row instead and
  // leave the real customer untouched.
  let existingId = null;
  // phone_number carries a unique index. When the row we found belongs to a real
  // customer we deliberately don't touch it — but we then can't reuse their phone
  // on the new row either, or the insert dies on that index and the signup fails
  // with "Could not save your submission." The number is still captured in
  // notes/forwarding_number; this column is only ever used as the dedupe key.
  let phoneTakenByActiveAccount = false;
  if (phoneNumber) {
    try {
      const r = await fetch(
        `${supabaseUrl}/rest/v1/clients?phone_number=eq.${encodeURIComponent(phoneNumber)}&select=id,status,payment_status,owner_user_id,paid_at&limit=1`,
        { headers: readHeaders }
      );
      if (r.ok) {
        const rows = await r.json().catch(() => []);
        const cand = rows[0];
        if (cand) {
          const paymentStatus = String(cand.payment_status || "").toLowerCase();
          const status = String(cand.status || "").toLowerCase();
          const unclaimed = !cand.owner_user_id && !cand.paid_at
            && (paymentStatus === "" || paymentStatus === "unpaid")
            && (status === "" || status === "pending");
          if (unclaimed) existingId = cand.id;
          else {
            phoneTakenByActiveAccount = true;
            console.warn("[onboarding] phone matches an active account — creating a separate row without the phone instead of overwriting it");
          }
        }
      }
    } catch (e) { console.warn("[onboarding] phone lookup:", e.message); }
  }
  const baseFields = {
    business_name: data.business_name, client_slug: finalSlug, notify_email: data.notify_email,
    plan: data.plan, status: safeStatus("pending"), notes: adminNotes,
    onboarding_id: onboardingId || null,
    report_frequency: data.report_frequency || "monthly",
    report_email: data.report_email || data.notify_email,
    services_offered: data.services_offered, service_area: data.service_area,
    // The owner's cell. Without this the assistant has no human to reach, so a
    // "yes" to live transfer silently degrades to lead capture (see
    // wantsLiveTransfer in api/provision.js).
    forwarding_number: (data.transfer_primary || "").trim() || null,
    offer_urgent_transfer: urgentBool, payment_amount: pricing.amount, payment_provider: "stripe",
    ai_prompt: aiConfig.ai_prompt, ai_greeting: aiConfig.ai_greeting,
    ai_personality: aiConfig.ai_personality, transfer_behavior: aiConfig.transfer_behavior,
    services_summary: aiConfig.services_summary, faq_summary: aiConfig.faq_summary,
    ...(quick || {}),
  };
  if (existingId) {
    // Their slug may already be on an open card page, so a second tap keeps it.
    if (data.nameless) delete baseFields.client_slug;
    const r = await fetch(`${supabaseUrl}/rest/v1/clients?id=eq.${existingId}`, { method: "PATCH", headers: writeHeaders, body: JSON.stringify(baseFields) });
    if (!r.ok) { const t = await r.text().catch(() => ""); throw new Error(`Update failed (${r.status}): ${t.slice(0,300)}`); }
    const rows = await r.json().catch(() => []);
    const row = rows[0]; if (!row) throw new Error("Update returned no row");
    return { row, existing: true };
  }
  // Private per-client push channel: a long random suffix makes the ntfy topic
  // effectively unguessable, so one client can't receive another's leads.
  // Generated once, only on first insert — never rotated on re-submit, or a
  // customer who already subscribed in the ntfy app would stop getting alerts.
  const ntfyTopic = `ali-${finalSlug}-${crypto.randomBytes(6).toString("hex")}`;
  const insertPayload = { ...baseFields, ntfy_topic: ntfyTopic, phone_number: phoneTakenByActiveAccount ? null : phoneNumber, active: true, payment_required: true, payment_pending: true, payment_status: "unpaid" };
  const insert = (payload) => fetch(`${supabaseUrl}/rest/v1/clients`, { method: "POST", headers: writeHeaders, body: JSON.stringify(payload) });
  let r = await insert(insertPayload);
  // 409 means we still collided with a unique index — the lookup above can miss
  // one (it only reads a single row, and it swallows network errors). Losing a
  // paying signup over a duplicate dedupe key is far worse than storing the row
  // without its phone or on a suffixed slug, so retry once stripped down.
  if (r.status === 409) {
    console.warn("[onboarding] insert conflicted on a unique index — retrying without phone/slug collision");
    r = await insert({ ...insertPayload, phone_number: null, client_slug: `${finalSlug}-${crypto.randomBytes(2).toString("hex")}` });
  }
  if (!r.ok) { const t = await r.text().catch(() => ""); throw new Error(`Insert failed (${r.status}): ${t.slice(0,300)}`); }
  const rows = await r.json().catch(() => []);
  const row = rows[0]; if (!row) throw new Error("Insert returned no row");
  return { row, existing: false };
}
async function safeNtfy(data) {
  try {
    const body = `New onboarding\nBusiness: ${data.business_name}\nIndustry: ${data.industry}\nPhone: ${data.business_phone}\nEmail: ${data.notify_email}\nPlan: ${data.plan}`;
    await fetch(`https://ntfy.sh/${NTFY_TOPIC}`, { method: "POST", headers: { Title: `New Onboarding (${data.plan}): ${data.business_name}`, Priority: "high", Tags: "rocket" }, body });
  } catch (e) { console.error("[onboarding] ntfy:", e.message); }
}
async function safeOwnerEmail(data) {
  try {
    const resendKey = process.env.RESEND_API_KEY;
    const notifyEmail = process.env.NOTIFY_EMAIL;
    if (!resendKey || !notifyEmail) return;
    const resend = new Resend(resendKey);
    await resend.emails.send({
      from: "AI Lead Intel <hello@aileadintel.com>",
      to: notifyEmail.split(",").map(e => e.trim()).filter(Boolean),
      subject: `[${data.plan.toUpperCase()}] New onboarding: ${data.business_name}`,
      html: `<div style="font-family:Arial,sans-serif;max-width:650px;margin:0 auto;background:#0a0a0c;color:#fff;padding:28px;border-radius:12px;"><h2 style="color:#ff6a00;margin-top:0;">New Onboarding</h2><p><strong>Plan:</strong> ${escapeHtml(data.plan.toUpperCase())}</p><p><strong>Business:</strong> ${escapeHtml(data.business_name)}</p><p><strong>Industry:</strong> ${escapeHtml(data.industry)}</p><p><strong>Phone:</strong> ${escapeHtml(data.business_phone)}</p><p><strong>Email:</strong> ${escapeHtml(data.notify_email)}</p><p><strong>Services:</strong> ${escapeHtml(data.services_offered || "—")}</p><p><strong>Area:</strong> ${escapeHtml(data.service_area || "—")}</p><p><strong>Notes:</strong><br>${escapeHtml(data.notes || "—")}</p></div>`,
    });
  } catch (e) { console.error("[onboarding] owner email:", e.message); }
}
async function safeCustomerEmail(data, finalSlug) {
  try {
    const resendKey = process.env.RESEND_API_KEY;
    if (!resendKey || !data.notify_email) return;
    const resend = new Resend(resendKey);
    const businessName = data.business_name || "your business";
    const isPro = data.plan === "pro";
    const dashUrl = isPro ? `https://aileadintel.com/dashboard/${finalSlug}` : `https://aileadintel.com/account`;
    const dashText = isPro ? `aileadintel.com/dashboard/${finalSlug}` : `aileadintel.com/account`;
    const dashLabel = isPro ? "★ Your Pro Dashboard" : "★ Your Dashboard";
    const dashboardBlock = `<div style="background:linear-gradient(135deg,rgba(255,106,0,0.06),transparent);border:1px solid rgba(255,106,0,0.22);border-radius:12px;padding:18px 20px;margin:0 0 20px 0;"><div style="font-family:monospace;font-size:10px;color:#ff6a00;letter-spacing:0.14em;text-transform:uppercase;font-weight:700;margin-bottom:8px;">${dashLabel}</div><a href="${dashUrl}" style="display:inline-block;font-family:monospace;font-size:13px;color:#ff6a00;background:#fff;border:1px solid #e5e7eb;border-radius:8px;padding:8px 12px;text-decoration:none;">${dashText}</a><div style="font-size:12px;color:#6b7280;margin-top:8px;">See your billing, your AI's number, and manage everything anytime. Sign in with the password you set after checkout.</div></div>`;
    await resend.emails.send({
      from: "AI Lead Intel <hello@aileadintel.com>",
      to: [data.notify_email],
      replyTo: "hello@aileadintel.com",
      subject: `We got your onboarding — ${businessName}`,
      html: `<!DOCTYPE html><html><body style="margin:0;padding:0;font-family:-apple-system,sans-serif;background:#f9fafb;"><div style="max-width:560px;margin:0 auto;padding:32px 20px;"><div style="background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:36px 32px;"><div style="display:flex;align-items:center;gap:10px;margin-bottom:24px;"><div style="width:30px;height:30px;border-radius:8px;background:linear-gradient(135deg,#ff6a00,#ff9a00);"></div><strong style="font-size:14px;color:#111827;">AI Lead Intel</strong></div><h1 style="font-size:22px;font-weight:600;color:#111827;margin:0 0 14px 0;">We got your onboarding ✅</h1><p style="margin:0 0 16px 0;font-size:15px;color:#374151;">Hey ${escapeHtml(businessName)},</p><p style="margin:0 0 20px 0;font-size:15px;color:#374151;">Thanks for signing up for the <strong>AI Lead Intel</strong>.</p>${dashboardBlock}<h2 style="font-size:16px;font-weight:600;color:#111827;margin:24px 0 12px 0;">What happens next</h2><ol style="margin:0 0 20px 0;padding-left:20px;font-size:14px;color:#374151;line-height:1.7;"><li><strong>Finish checkout:</strong> Your AI gets its own phone number right after.</li><li><strong>Check your email:</strong> We send you the number and the steps to forward your missed calls to it.</li><li><strong>Test it:</strong> Call the number and hear your AI answer.</li></ol><p style="margin:18px 0 6px 0;font-size:14px;color:#374151;">Reply anytime — our team responds fast.</p><p style="margin:0;font-size:14px;color:#374151;">— AI Lead Intel</p></div></div></body></html>`,
    });
  } catch (e) { console.error("[onboarding] customer email:", e.message); }
}
async function runAllNotificationsSafely(data, finalSlug) {
  // Quick signups go live the moment they pay and get the "you're live" email then,
  // so the "within 24 hours our team builds…" email would be wrong for them.
  try { await Promise.allSettled([safeNtfy(data), data.nameless ? null : safeOwnerEmail(data), data.quick ? null : safeCustomerEmail(data, finalSlug)]); }
  catch (e) { console.error("[onboarding] notif wrap:", e.message); }
}
async function safeCheckoutFailAlert(data, finalSlug, errorDetail) {
  try {
    const body = `Checkout FAILED for a new onboarding — fix ASAP.\nBusiness: ${data.business_name}\nPlan: ${data.plan}\nSlug: ${finalSlug}\nReason: ${errorDetail}`;
    await fetch(`https://ntfy.sh/${NTFY_TOPIC}`, { method: "POST", headers: { Title: `Stripe checkout FAILED: ${data.business_name}`, Priority: "urgent", Tags: "warning,money_with_wings" }, body });
  } catch (e) { console.error("[onboarding] checkout fail alert:", e.message); }
}
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).json({ ok: true });
  if (req.method !== "POST") return res.status(405).json({ success: false, error: "Method not allowed" });
  let ip = "unknown";
  try {
    ip = getClientIp(req);
    const limit = rateLimit(`onboarding:${ip}`, 12, 60 * 60);
    if (!limit.ok) { res.setHeader("Retry-After", String(limit.retryAfter)); return res.status(429).json({ success: false, error: "Too many tries. Wait a bit, or email hello@aileadintel.com." }); }
  } catch (e) { console.error("[onboarding] rate-limit:", e.message); }
  let body = req.body || {};
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (_) { body = {}; } }
  if (body.website_url || body.company_size_other || body._gotcha) return res.status(200).json({ success: true });
  try {
    // One tap from /start: the page sends only the signed link, so the answers come from
    // their Facebook form. Anything they typed on the page wins.
    if (body.flow === "quick" && body.l && (okStart(String(body.l), String(body.s || "")) || okPhone(String(body.l), String(body.s || "")))) {
      const lead = await getLead(body.l);
      if (lead) {
        const fill = { business_name: lead.business_name, notify_email: lead.email, business_phone: lead.phone, transfer_primary: lead.phone, industry: tradeKey(lead.industry) || "other" };
        for (const [k, v] of Object.entries(fill)) if (!String(body[k] || "").trim()) body[k] = v || "";
      }
    }
    // The ad page (/free): only a cell and email before the card. /finish asks the rest.
    const nameless = body.flow === "quick" && body.ad === true && !String(body.business_name || "").trim();
    if (nameless) {
      body.business_name = NO_NAME;
      body.client_slug = `shop-${crypto.randomBytes(4).toString("hex")}`;
      body.business_phone = body.transfer_primary;
    }
    const data = normalizeData(body);
    data.nameless = nameless;
    if (!data.business_name) return res.status(400).json({ success: false, error: "Missing business name" });
    if (!data.notify_email) return res.status(400).json({ success: false, error: "Missing notification email" });
    let cancelUrl = "https://aileadintel.com/onboarding.html?canceled=1";
    if (data.quick) {
      data.business_name = data.quick.business;
      data.notify_email = String(data.notify_email).trim().toLowerCase();
      if (!/^[^\s@,<>]+@[^\s@,<>]+\.[A-Za-z]{2,}$/.test(data.notify_email)) return res.status(400).json({ success: false, error: "That email doesn't look right." });
      if (String(data.transfer_primary).replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "").length !== 10) return res.status(400).json({ success: false, error: "Type your 10-digit cell number." });
      if (!(await realPhone(data.transfer_primary))) return res.status(400).json({ success: false, error: BAD_PHONE });
      const l = String(body.l || ""), s = String(body.s || "");
      cancelUrl = "https://aileadintel.com/turn-on?canceled=1" + (l && (okStart(l, s) || okPhone(l, s)) ? `&l=${encodeURIComponent(l)}&s=${encodeURIComponent(s)}` : "");
    }
    // Runs alongside the steps below so it doesn't slow the tap down; awaited before we answer.
    let leadSaved = Promise.resolve();
    if (nameless) {
      cancelUrl = `https://aileadintel.com/free?canceled=1${data.quick.trade !== "other" ? `&t=${data.quick.trade}` : ""}`;
      leadSaved = processSiteLead({ phone: data.transfer_primary, email: data.notify_email, trade: data.quick.trade, calls: body.missed_calls, job: body.job_value }).catch((e) => console.error("[onboarding] site lead:", e.message));
    }
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SECRET_KEY;
    if (!supabaseUrl || !supabaseKey) return res.status(500).json({ success: false, error: "Server misconfigured" });
    if (data.quick) { data.services_offered = data.quick.jobs.join(", "); data.service_area = data.quick.area; }
    let finalSlug = await resolveSlug(data, supabaseUrl, supabaseKey);
    const onboardingId = await saveOnboardingToSupabase(data, supabaseUrl, supabaseKey);
    let clientResult;
    try { clientResult = await createClientRow(data, onboardingId, finalSlug, supabaseUrl, supabaseKey); }
    catch (err) {
      console.error("[onboarding] FATAL clients save:", err.message);
      await leadSaved;
      try { await runAllNotificationsSafely(data, finalSlug); } catch (_) {}
      return res.status(500).json({ success: false, error: "Could not save your submission." });
    }
    const clientRow = clientResult.row;
    // The conflict retry inside createClientRow can suffix the slug. The slug is
    // the dashboard URL we email and return, so read back what actually landed.
    finalSlug = clientRow.client_slug || finalSlug;

    // ── Instant SMS lead-alert number ──────────────────────────────────
    // Store the owner's cell (their transfer number — "usually your cell") so
    // the call webhook can text them the moment a lead comes in. Best-effort
    // and isolated: if the alert_sms_number column doesn't exist yet, this PATCH
    // fails harmlessly and onboarding still completes (email stays the backup).
    try {
      const cellDigits = String(data.transfer_primary || data.business_phone || "").replace(/\D/g, "");
      let alertSms = "";
      if (cellDigits.length === 10) alertSms = `+1${cellDigits}`;
      else if (cellDigits.length === 11 && cellDigits[0] === "1") alertSms = `+${cellDigits}`;
      // Carrier (A2P 10DLC) rule: only text owners who opted in.
      const smsOptIn = data.sms_opt_in === true || data.sms_opt_in === "yes" || data.sms_opt_in === "on";
      if (alertSms && smsOptIn) {
        const r = await fetch(`${supabaseUrl}/rest/v1/clients?id=eq.${clientRow.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}`, Prefer: "return=minimal" },
          body: JSON.stringify({ alert_sms_number: alertSms }),
        });
        if (!r.ok) console.warn("[onboarding] alert_sms_number PATCH skipped:", r.status, (await r.text().catch(() => "")).slice(0, 160));
      }
    } catch (e) {
      console.warn("[onboarding] alert_sms_number set failed (non-fatal):", e.message);
    }

    // ── Trial-abuse guard ──────────────────────────────────────────────
    // If this email already STARTED a subscription, no second free trial. Reaching
    // the card page and leaving doesn't count: paid_at is only set once checkout
    // is finished. The owner's own emails always get the trial, for testing.
    const EXCEPTION_EMAILS = ['ay5570037@gmail.com', 'andrew3333422@gmail.com'];
    let noTrial = false;
    try {
      const em = (clientRow.notify_email || '').trim().toLowerCase();
      if (em && !EXCEPTION_EMAILS.includes(em)) {
        const priorRes = await fetch(
          `${supabaseUrl}/rest/v1/clients?notify_email=ilike.${encodeURIComponent(em)}&id=neq.${clientRow.id}&paid_at=not.is.null&select=id`,
          { headers: { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` } }
        );
        const prior = await priorRes.json().catch(() => []);
        if (Array.isArray(prior) && prior.length > 0) {
          noTrial = true;
          console.log(`[onboarding] repeat email ${em} — no free trial (${prior.length} prior account(s))`);
        }
      }
    } catch (e) {
      console.error('[onboarding] trial-history check failed (defaulting to trial):', e.message);
    }

    // ── Create the Stripe Checkout Session ──
    // client_reference_id + metadata carry the client_slug so the webhook and
    // the return handler can match the payment to this client with certainty.
    // success_url embeds ?slug=<slug> and Stripe fills in the session id.
    const sub = await createCheckoutRedirect({
      plan: clientRow.plan || data.plan,
      clientSlug: clientRow.client_slug,
      customerEmail: clientRow.notify_email || data.notify_email || "",
      noTrial,
      promoBox: !data.quick,
      successUrl: `https://aileadintel.com/api/onboarding-return?slug=${encodeURIComponent(clientRow.client_slug)}&session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl,
    });
    await leadSaved;
    if (!sub.ok) {
      // Log the real reason and alert the owner; the customer only sees a soft message.
      console.error("[onboarding] stripe create error:", sub.error);
      await safeCheckoutFailAlert(data, finalSlug, sub.error);
      return res.status(502).json({
        success: false,
        error: "Checkout is temporarily unavailable. Please try again in a few minutes — if it keeps happening, email hello@aileadintel.com.",
      });
    }
    console.log("[onboarding] stripe checkout session created:", sub.sessionId);
    // Store the Checkout Session id on the client row. The real subscription id
    // isn't known until checkout completes; the webhook writes it then. Storing
    // the session id gives the return handler a fallback lookup key.
    try {
      await fetch(`${supabaseUrl}/rest/v1/clients?id=eq.${clientRow.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}`, Prefer: "return=minimal" },
        body: JSON.stringify({ payment_external_id: sub.sessionId }),
      });
    } catch (e) {
      console.error("[onboarding] failed to store checkout session id:", e.message);
    }

    // Checkout session created → now it's safe to notify the owner and send the
    // customer their welcome email (a failed checkout never sends a "you're all
    // set" email).
    try { await runAllNotificationsSafely(data, finalSlug); } catch (e) { console.error("[onboarding] notif:", e.message); }

    const checkoutUrl = sub.redirect;   // the Stripe hosted checkout URL

    const responseBody = {
      success: true,
      existing_client: clientResult.existing,
      client_slug: clientRow.client_slug,
      plan: clientRow.plan || data.plan,
      business_name: clientRow.business_name || data.business_name || "",
      report_frequency: clientRow.report_frequency || null,
      report_email: data.quick ? null : clientRow.report_email || null,   // /turn-on may not be allowed to see it
      checkout_url: checkoutUrl,
      no_trial: noTrial,   // the page must say it's $79 today before sending them on
      // kept for backward-compat with any older frontend still reading this key
      paypal_redirect: checkoutUrl,
    };
    console.log("[onboarding] FINAL RESPONSE — checkout_url:", checkoutUrl ? checkoutUrl : "(EMPTY)");
    return res.status(200).json(responseBody);
  } catch (error) {
    console.error("[onboarding] UNHANDLED:", error.message);
    return res.status(500).json({ success: false, error: "Unexpected server error." });
  }
}
