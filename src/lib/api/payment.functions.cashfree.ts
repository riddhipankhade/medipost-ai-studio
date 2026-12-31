/**
 * payment.functions.ts — Cashfree Subscriptions
 *
 * Replaces the PayU Standing Instruction integration.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT CHANGED FROM PAYU, AND WHY
 *
 * 1. No hashing anywhere. Cashfree authenticates with x-client-id /
 *    x-client-secret headers. The SHA512 request/reverse hashes are gone.
 *
 * 2. The authorisation payment IS the first payment.
 *    PayU: initial txn + si=1 registered a mandate alongside it.
 *    Cashfree: `authorization_amount` is charged at checkout and, with
 *    `authorization_amount_refund: false`, we keep it. So the ₹1 trial fee and
 *    the ₹499 first month both ride on the auth charge, exactly as before.
 *
 * 3. Renewals must be scheduled a day ahead. Verified against Cashfree's
 *    cut-off table (docs: payments/subscription/charge):
 *
 *      UPI AutoPay same-day debit is "Not Allowed" in EVERY row.
 *      T+1 is the earliest, and only if raised before 21:00.
 *      T+2 .. T+14 always allowed. T+15 is not.
 *
 *    PayU's si_create_auto_debit debited more or less immediately. Porting that
 *    logic unchanged would have made every single renewal fail. The cron now
 *    raises the charge BEFORE next_billing_date and passes
 *    payment_schedule_date, guarded by subscriptions.cashfree_charge_raised_for.
 *
 * 4. Access is granted on the authorisation PAYMENT succeeding, not on the
 *    mandate reaching ACTIVE. UPI AutoPay mandates sit in
 *    BANK_APPROVAL_PENDING for minutes after the customer pays. Waiting for
 *    ACTIVE would lock out a customer who has already been debited.
 *    auto_renew is only set once the mandate really is ACTIVE.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ENVIRONMENT (Vercel)
 *   CASHFREE_CLIENT_ID
 *   CASHFREE_CLIENT_SECRET
 *   CASHFREE_WEBHOOK_SECRET
 *   CASHFREE_ENV            "sandbox" | "production"
 *
 * STATUS: NOT DEPLOYED. Nothing here has been exercised against a live
 * Cashfree account. See the sandbox checklist at the bottom of this file.
 */

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import crypto from "crypto";
import { createServerClient, parseCookieHeader } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { getRequestHeader } from "@tanstack/react-start/server";

// ── Supabase helpers (unchanged from the PayU version) ───────────────────────

function getSupabase() {
  const cookieHeader = getRequestHeader("cookie") ?? "";
  return createServerClient(
    process.env.SUPABASE_URL!,
    process.env.SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return parseCookieHeader(cookieHeader)
            .filter((c) => c.value !== undefined)
            .map((c) => ({ name: c.name, value: c.value as string }));
        },
        setAll() {},
      },
    }
  );
}

function getSupabaseAdmin() {
  return createClient(
    process.env.SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
}

// ── Plan catalogue ───────────────────────────────────────────────────────────
// Amounts are numbers here, not strings: Cashfree takes JSON numbers, unlike
// PayU's form-encoded "499.00".

const PLAN_CATALOG: Record<
  string,
  { amount: number; productinfo: string; cfPlanId: string }
> = {
  growth: {
    amount: 499,
    productinfo: "Medipost Growth Plan",
    cfPlanId: "medipost_growth_v1",
  },
  pro_clinic: {
    amount: 999,
    productinfo: "Medipost Pro Clinic Plan",
    cfPlanId: "medipost_pro_clinic_v1",
  },
};

const TRIAL_PLAN_KEY = "growth";
const TRIAL_PRICE    = 1;
const TRIAL_DAYS     = 7;

/** Live subscriptions are 'active' OR 'trialing'. Never gate on 'active' alone. */
const LIVE_STATUSES = ["active", "trialing"] as const;

// ─────────────────────────────────────────────────────────────────────────────
// Cashfree HTTP client
// ─────────────────────────────────────────────────────────────────────────────

const CF_API_VERSION = "2026-01-01";

function cfBaseUrl(): string {
  return process.env.CASHFREE_ENV === "production"
    ? "https://api.cashfree.com/pg"
    : "https://sandbox.cashfree.com/pg";
}

function cfHeaders(idempotencyKey?: string): Record<string, string> {
  const h: Record<string, string> = {
    accept:            "application/json",
    "content-type":    "application/json",
    "x-api-version":   CF_API_VERSION,
    "x-client-id":     process.env.CASHFREE_CLIENT_ID!,
    "x-client-secret": process.env.CASHFREE_CLIENT_SECRET!,
  };
  if (idempotencyKey) h["x-idempotency-key"] = idempotencyKey;
  return h;
}

type CfResult<T> =
  | { ok: true;  status: number; data: T }
  | { ok: false; status: number; code: string; message: string };

/**
 * Single entry point for every Cashfree call.
 *
 * Never throws on an API error and never lets a Cashfree message reach the
 * customer — provider errors are logged server-side and returned as structured
 * data for the caller to translate into something calm and actionable.
 */
async function cfRequest<T = any>(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  idempotencyKey?: string,
): Promise<CfResult<T>> {
  const url = `${cfBaseUrl()}${path}`;

  try {
    const res = await fetch(url, {
      method,
      headers: cfHeaders(idempotencyKey),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    const text = await res.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }

    if (!res.ok) {
      const code    = String(parsed?.code ?? `http_${res.status}`);
      const message = String(parsed?.message ?? text.slice(0, 300));
      console.error(
        `[cashfree] ${method} ${path} -> ${res.status} code=${code} message=${message}`
      );
      return { ok: false, status: res.status, code, message };
    }

    return { ok: true, status: res.status, data: parsed as T };
  } catch (e: any) {
    console.error(`[cashfree] ${method} ${path} -> network error:`, e?.message ?? e);
    return {
      ok: false,
      status: 0,
      code: "network_error",
      message: e?.message ?? "Network error calling Cashfree",
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Plan provisioning
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Makes sure the ON_DEMAND plan exists in Cashfree, creating it on first use.
 *
 * ON_DEMAND rather than PERIODIC, deliberately:
 *   - PERIODIC fixes the charge amount at the plan level, which would break
 *     voucher discounts on the first month.
 *   - ON_DEMAND keeps Medipost's existing renewal machinery in charge of when
 *     and how much to charge. That machinery was never the part that failed
 *     under PayU — mandate registration was.
 *
 * plan_max_amount is the ceiling the customer authorises. It is set to the
 * plan price, so a Growth customer sees "up to ₹499/month" and not a number
 * larger than they are agreeing to pay.
 */
async function ensureCashfreePlan(planKey: string): Promise<{ ok: boolean; error?: string }> {
  const plan = PLAN_CATALOG[planKey];
  if (!plan) return { ok: false, error: `Unknown plan: ${planKey}` };

  const existing = await cfRequest("GET", `/plans/${encodeURIComponent(plan.cfPlanId)}`);
  if (existing.ok) return { ok: true };
  if (existing.status !== 404) {
    return { ok: false, error: `${existing.code}: ${existing.message}` };
  }

  const created = await cfRequest("POST", "/plans", {
    plan_id:         plan.cfPlanId,
    plan_name:       plan.productinfo.slice(0, 40), // Cashfree caps plan_name at 40
    plan_type:       "ON_DEMAND",
    plan_currency:   "INR",
    plan_max_amount: plan.amount,
    plan_note:       plan.productinfo,
  });

  if (!created.ok) {
    // A concurrent request may have created it a moment ago. Re-check before
    // declaring failure.
    const recheck = await cfRequest("GET", `/plans/${encodeURIComponent(plan.cfPlanId)}`);
    if (recheck.ok) return { ok: true };
    return { ok: false, error: `${created.code}: ${created.message}` };
  }

  return { ok: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared helpers
// ─────────────────────────────────────────────────────────────────────────────

/** IST ISO-8601 with offset. Cashfree stores timestamps in IST. */
function istIso(d: Date): string {
  const ist = new Date(d.getTime() + (5.5 * 60 - -d.getTimezoneOffset()) * 60_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}` +
    `T${pad(ist.getUTCHours())}:${pad(ist.getUTCMinutes())}:${pad(ist.getUTCSeconds())}+05:30`
  );
}

/**
 * Applies a voucher to a plan price.
 * Lifted unchanged from the PayU version so discount behaviour does not drift.
 */
async function applyVoucher(
  supabase: ReturnType<typeof getSupabase>,
  planKey: string,
  baseAmount: number,
  voucherCode?: string,
): Promise<number> {
  if (!voucherCode) return baseAmount;

  const { data: voucher } = await supabase
    .from("vouchers")
    .select("discount_percentage, applicable_plans, max_uses, used_count, expires_at")
    .eq("code", voucherCode.trim().toUpperCase())
    .eq("is_active", true)
    .single();

  if (
    voucher &&
    voucher.applicable_plans.includes(planKey) &&
    !(voucher.expires_at && new Date(voucher.expires_at) < new Date()) &&
    !(voucher.max_uses !== null && voucher.used_count >= voucher.max_uses)
  ) {
    const discount = baseAmount * (Number(voucher.discount_percentage) / 100);
    // Floor of ₹1: Cashfree rejects an authorisation below ₹1 on UPI and cards.
    return Math.max(1, Number((baseAmount - discount).toFixed(2)));
  }

  return baseAmount;
}

async function consumeVoucher(
  supabase: ReturnType<typeof getSupabase>,
  voucherCode?: string,
): Promise<void> {
  if (!voucherCode) return;
  const { data: v } = await supabase
    .from("vouchers")
    .select("id, used_count")
    .eq("code", voucherCode.trim().toUpperCase())
    .single();
  if (v) {
    await supabase
      .from("vouchers")
      .update({ used_count: v.used_count + 1, updated_at: new Date().toISOString() })
      .eq("id", v.id);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. createCashfreeSubscription   (replaces createPayUHash)
// ─────────────────────────────────────────────────────────────────────────────

export const createCashfreeSubscription = createServerFn({ method: "POST" })
  .validator(z.object({
    planKey:     z.string(),
    voucherCode: z.string().optional(),
    startTrial:  z.boolean().optional(),
  }))
  .handler(async ({ data }) => {
    const plan = PLAN_CATALOG[data.planKey];
    if (!plan) throw new Error("Invalid plan selected.");

    const supabase = getSupabase();
    const { data: { user }, error } = await supabase.auth.getUser();
    if (error || !user) throw new Error("Unauthorized. Please sign in.");

    // Trial eligibility — unchanged rule: one trial per account, ever.
    let isTrial = false;
    if (data.startTrial && data.planKey === TRIAL_PLAN_KEY) {
      const { data: existingSub } = await supabase
        .from("subscriptions")
        .select("trial_used_at")
        .eq("user_id", user.id)
        .maybeSingle();
      isTrial = !existingSub?.trial_used_at;
    }

    const planReady = await ensureCashfreePlan(data.planKey);
    if (!planReady.ok) {
      console.error(`[createCashfreeSubscription] plan provisioning failed: ${planReady.error}`);
      throw new Error("Couldn't start checkout just now. Please try again in a moment.");
    }

    // The amount charged AT CHECKOUT. For a trial that is ₹1; otherwise the
    // plan price, with any voucher applied.
    const firstChargeAmount = isTrial
      ? TRIAL_PRICE
      : await applyVoucher(supabase, data.planKey, plan.amount, data.voucherCode);

    const subscriptionId = `mp_${user.id.replace(/-/g, "").slice(0, 10)}_${Date.now()}`;

    const firstname =
      (user.user_metadata?.full_name as string | undefined)?.split(" ")[0]
      ?? user.email?.split("@")[0]
      ?? "User";

    const phoneRaw = (user.user_metadata?.phone as string | undefined) ?? "";
    const phone    = phoneRaw.replace(/\D/g, "").slice(-10) || "9999999999";

    // .trim() and strip trailing slashes before this value goes anywhere near
    // a URL. On 16 Dec the APP_URL secret was found holding six trailing
    // spaces, which turned links into "https://www.medipostai.com%20%20%20...".
    // A malformed return_url here is sent to Cashfree at subscription creation
    // and may be why the native checkout rejects the session while the desktop
    // modal path — which never uses return_url — works.
    const appUrl = (
      process.env.VITE_APP_URL ?? process.env.APP_URL ?? "https://www.medipostai.com"
    ).trim().replace(/\/+$/, "");

    // Mandate validity. Long-lived: the mandate should outlast the subscription,
    // and cancellation is explicit via cancelSubscription, never by expiry.
    const expiry = new Date();
    expiry.setFullYear(expiry.getFullYear() + 10);

    const created = await cfRequest(
      "POST",
      "/subscriptions",
      {
        subscription_id: subscriptionId,
        customer_details: {
          customer_name:  firstname,
          customer_email: user.email!,
          customer_phone: phone,
        },
        plan_details: { plan_id: plan.cfPlanId },
        authorization_details: {
          // This IS the first payment. We keep it.
          authorization_amount:        firstChargeAmount,
          authorization_amount_refund: false,
          payment_methods:             ["upi", "card", "enach"],
        },
        subscription_meta: {
          return_url:           `${appUrl}/subscription?cf_sub=${encodeURIComponent(subscriptionId)}`,
          notification_channel: ["EMAIL"],
        },
        subscription_expiry_time: istIso(expiry),
        subscription_tags: {
          // Shown to the customer in their UPI app / on their statement.
          psp_note: isTrial
            ? "Medipost Growth 7-day trial"
            : plan.productinfo,
          plan_key: data.planKey,
          is_trial: String(isTrial),
        },
      },
      subscriptionId, // idempotency key
    );

    if (!created.ok) {
      console.error(
        `[createCashfreeSubscription] create failed for user ${user.id}: ` +
        `${created.code} ${created.message}`
      );
      throw new Error("Couldn't start checkout just now. Please try again in a moment.");
    }

    const sessionId = created.data?.subscription_session_id;
    if (!sessionId) {
      console.error(
        `[createCashfreeSubscription] no subscription_session_id in response for ${subscriptionId}`
      );
      throw new Error("Couldn't start checkout just now. Please try again in a moment.");
    }

    // Park the pending subscription_id so the webhook can find this user even
    // if the customer never returns to the browser. Deliberately does NOT
    // grant access or set auto_renew — nothing has been paid yet.
    await supabase
      .from("subscriptions")
      .update({
        cashfree_subscription_id: subscriptionId,
        cashfree_sub_ref:         created.data?.cf_subscription_id ?? null,
        updated_at:               new Date().toISOString(),
      })
      .eq("user_id", user.id);

    return {
      subscriptionId,
      subscriptionSessionId: sessionId,
      mode:   process.env.CASHFREE_ENV === "production" ? "production" : "sandbox",
      amount: firstChargeAmount,
      isTrial,
      planKey: data.planKey,
    };
  });

// ─────────────────────────────────────────────────────────────────────────────
// 2. Activation core — shared by the browser return and the webhook
// ─────────────────────────────────────────────────────────────────────────────

export type ActivationResult =
  | { handled: "already_processed" | "activated" | "renewal_extended" | "mandate_confirmed" }
  | { handled: "ignored"; reason: string };

/**
 * Decides whether the customer has actually paid.
 *
 * The authorisation PAYMENT and the MANDATE settle separately. A UPI AutoPay
 * customer is debited immediately but the mandate can sit in
 * BANK_APPROVAL_PENDING for minutes afterwards. Gating access on the mandate
 * would lock out someone whose money we have already taken.
 */
function authPaymentSucceeded(subscription: any): boolean {
  const authStatus = String(subscription?.authorization_details?.authorization_status ?? "").toUpperCase();
  const subStatus  = String(subscription?.subscription_status ?? "").toUpperCase();

  if (["ACTIVE", "SUCCESS"].includes(authStatus)) return true;
  // BANK_APPROVAL_PENDING is only reached after the customer completes payment.
  return ["ACTIVE", "BANK_APPROVAL_PENDING"].includes(subStatus);
}

/** The mandate is genuinely usable for future debits only when ACTIVE. */
function mandateIsActive(subscription: any): boolean {
  return String(subscription?.subscription_status ?? "").toUpperCase() === "ACTIVE";
}

// ─────────────────────────────────────────────────────────────────────────────
// Meta Conversions API — server-side StartTrial / Purchase
//
// The browser cannot fire these reliably: UPI AutoPay confirms after the ~30s
// client window, so the dataLayer push usually never happens and Meta sees no
// StartTrial / Purchase. They are therefore sent from the server, from the one
// place a payment is known to have truly succeeded (applyActivation, below).
// Every call is wrapped so a tracking failure can NEVER affect activation.
// Requires the Vercel env var META_CAPI_TOKEN.
// ─────────────────────────────────────────────────────────────────────────────
const META_PIXEL_ID = "935367629413770";

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sendMetaEvent(opts: {
  eventName: "StartTrial" | "Purchase";
  eventId:   string;
  email?:    string | null;
  value:     number;
}): Promise<void> {
  const token = process.env.META_CAPI_TOKEN;
  if (!token) {
    console.warn(`[meta-capi] META_CAPI_TOKEN not set — skipping ${opts.eventName}`);
    return;
  }
  try {
    const user_data: Record<string, unknown> = {};
    if (opts.email) user_data.em = [await sha256Hex(opts.email.trim().toLowerCase())];

    const body = {
      data: [{
        event_name:       opts.eventName,
        event_time:       Math.floor(Date.now() / 1000),
        action_source:    "website",
        event_id:         opts.eventId,
        event_source_url: "https://www.medipostai.com/subscription",
        user_data,
        custom_data:      { value: opts.value, currency: "INR" },
      }],
    };

    const res = await fetch(
      `https://graph.facebook.com/v21.0/${META_PIXEL_ID}/events?access_token=${encodeURIComponent(token)}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
    );
    if (!res.ok) {
      console.error(`[meta-capi] ${opts.eventName} failed: ${res.status} ${await res.text()}`);
    } else {
      console.log(`[meta-capi] sent ${opts.eventName} value=${opts.value} id=${opts.eventId}`);
    }
  } catch (e: any) {
    console.error(`[meta-capi] ${opts.eventName} error:`, e?.message ?? e);
  }
}

/**
 * Writes the activation to the database.
 *
 * Idempotent on cashfree_payment_id: whichever of the browser return and the
 * webhook arrives first wins; the second is a no-op.
 */
async function applyActivation(args: {
  subscriptionId: string;
  subscription:   any;      // Cashfree subscription entity
  paymentRef:     string;   // payment_id of the auth charge
}): Promise<ActivationResult> {
  const { subscriptionId, subscription, paymentRef } = args;
  const supabase = getSupabaseAdmin();

  const { data: subRow } = await supabase
    .from("subscriptions")
    .select("user_id, trial_used_at, cashfree_payment_id, canceled_at, auto_renew")
    .eq("cashfree_subscription_id", subscriptionId)
    .maybeSingle();

  if (!subRow) {
    console.error(
      `[cashfree][ORPHAN_SUBSCRIPTION] Paid subscription ${subscriptionId} has no matching ` +
      `subscriptions row. Manual reconciliation needed.`
    );
    return { handled: "ignored", reason: "no_subscription_row" };
  }

  if (subRow.cashfree_payment_id && subRow.cashfree_payment_id === paymentRef) {
    // Already applied. Still worth promoting auto_renew if the mandate has
    // since reached ACTIVE — that is a second, later webhook.
    if (mandateIsActive(subscription) && !subRow.auto_renew && !subRow.canceled_at) {
      await supabase
        .from("subscriptions")
        .update({
          auto_renew:        true,
          cashfree_auth_ref: subscription?.authorization_details?.authorization_reference ?? null,
          updated_at:        new Date().toISOString(),
        })
        .eq("user_id", subRow.user_id);
      return { handled: "mandate_confirmed" };
    }
    return { handled: "already_processed" };
  }

  if (!authPaymentSucceeded(subscription)) {
    return {
      handled: "ignored",
      reason:  `auth_not_successful:${subscription?.subscription_status ?? "unknown"}`,
    };
  }

  const planKey = String(subscription?.subscription_tags?.plan_key ?? "");
  const plan    = PLAN_CATALOG[planKey];
  if (!plan) {
    console.error(
      `[cashfree][UNKNOWN_PLAN] subscription ${subscriptionId} carries plan_key="${planKey}". ` +
      `Manual reconciliation needed.`
    );
    return { handled: "ignored", reason: "unresolved_plan" };
  }

  const wantsTrial = String(subscription?.subscription_tags?.is_trial ?? "") === "true";
  // A second trial is never granted silently, even if the tag says so.
  const grantTrial = wantsTrial && !subRow.trial_used_at;

  const { data: planRow } = await supabase
    .from("plans")
    .select("id")
    .eq("name", planKey)
    .maybeSingle();

  if (!planRow) throw new Error(`Plan "${planKey}" not found in plans table.`);

  const now        = new Date();
  const nowIso     = now.toISOString();
  const periodDays = grantTrial ? TRIAL_DAYS : 30;

  const expiresAt = new Date(now);
  expiresAt.setDate(expiresAt.getDate() + periodDays);

  // next_billing_date is the day money should move. The cron raises the charge
  // the day before, because UPI AutoPay cannot be debited same-day.
  const nextBilling = new Date(expiresAt);

  const active = mandateIsActive(subscription);

  const { error: upErr } = await supabase
    .from("subscriptions")
    .update({
      plan_id:              planRow.id,
      plan:                 planKey,
      status:               grantTrial ? "trialing" : "active",
      plan_expires_at:      expiresAt.toISOString(),
      current_period_start: nowIso,
      current_period_end:   expiresAt.toISOString(),

      cashfree_sub_ref:       subscription?.cf_subscription_id ?? null,
      cashfree_payment_id:    paymentRef,
      cashfree_auth_ref:      subscription?.authorization_details?.authorization_reference ?? null,
      cashfree_payment_group: subscription?.authorization_details?.payment_group ?? null,

      // auto_renew only once the mandate is genuinely ACTIVE. If it is still
      // BANK_APPROVAL_PENDING the customer keeps access (they paid) and the
      // later SUBSCRIPTION_STATUS_CHANGED webhook promotes this to true.
      auto_renew:        active,
      next_billing_date: active ? nextBilling.toISOString() : null,

      cashfree_charge_raised_for: null,
      ...(grantTrial ? { trial_used_at: nowIso } : {}),
      canceled_at: null,
      updated_at:  nowIso,
    })
    .eq("user_id", subRow.user_id);

  if (upErr) throw new Error(`Activation update failed: ${upErr.message}`);

  console.log(
    `[cashfree] Activated user ${subRow.user_id} on ${planKey}` +
    `${grantTrial ? " (trial)" : ""} — mandate ${active ? "ACTIVE" : "PENDING"} — ` +
    `payment ${paymentRef}`
  );

  // Meta Conversions API — server-side, reliable. Runs only on a genuine
  // first-time activation (this path is idempotent), so each event fires once.
  // Awaited but fully wrapped: a tracking failure cannot fail activation.
  const metaEmail = subscription?.customer_details?.customer_email ?? null;
  if (grantTrial) {
    await sendMetaEvent({ eventName: "StartTrial", eventId: `${subscriptionId}:start_trial`, email: metaEmail, value: 1 });
  }
  await sendMetaEvent({
    eventName: "Purchase",
    eventId:   `${subscriptionId}:purchase`,
    email:     metaEmail,
    value:     grantTrial ? 1 : plan.amount, // ₹1 for the trial mandate, plan price for a direct buy
  });

  return { handled: "activated" };
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. verifyCashfreeSubscription   (replaces verifyPayUPayment)
//
// Called when the customer lands back on /subscription?cf_sub=...
// There is no hash to check: we ask Cashfree directly what happened.
// ─────────────────────────────────────────────────────────────────────────────

export const verifyCashfreeSubscription = createServerFn({ method: "POST" })
  .validator(z.object({
    subscriptionId: z.string(),
    voucherCode:    z.string().optional(),
  }))
  .handler(async ({ data }) => {
    const supabase = getSupabase();
    const { data: { user }, error } = await supabase.auth.getUser();
    if (error || !user) throw new Error("Unauthorized. Please sign in.");

    // The subscription_id must belong to the signed-in user. Without this a
    // crafted id could activate someone else's row.
    const { data: ownRow } = await supabase
      .from("subscriptions")
      .select("user_id")
      .eq("user_id", user.id)
      .eq("cashfree_subscription_id", data.subscriptionId)
      .maybeSingle();

    if (!ownRow) throw new Error("This checkout doesn't belong to your account.");

    const fetched = await cfRequest(
      "GET",
      `/subscriptions/${encodeURIComponent(data.subscriptionId)}`
    );

    if (!fetched.ok) {
      console.error(
        `[verifyCashfreeSubscription] fetch failed for ${data.subscriptionId}: ` +
        `${fetched.code} ${fetched.message}`
      );
      throw new Error("We couldn't confirm your payment yet. Please refresh in a minute.");
    }

    const sub        = fetched.data;
    const paymentRef = String(sub?.authorization_details?.payment_id ?? data.subscriptionId);

    const result = await applyActivation({
      subscriptionId: data.subscriptionId,
      subscription:   sub,
      paymentRef,
    });

    if (result.handled === "ignored") {
      const status = String(sub?.subscription_status ?? "").toUpperCase();

      if (["INITIALIZED"].includes(status)) {
        return { success: false, pending: true, message: "Waiting for your bank to confirm. This usually takes a minute." };
      }
      if (["LINK_EXPIRED", "CANCELLED", "EXPIRED"].includes(status)) {
        return { success: false, pending: false, message: "That checkout expired. Please start again." };
      }

      console.warn(
        `[verifyCashfreeSubscription] not activated for ${data.subscriptionId}: ${result.reason}`
      );
      return { success: false, pending: true, message: "We couldn't confirm your payment yet. Please refresh in a minute." };
    }

    if (result.handled === "activated") {
      await consumeVoucher(supabase, data.voucherCode);
    }

    const { data: fresh } = await supabase
      .from("subscriptions")
      .select("plan_expires_at, auto_renew")
      .eq("user_id", user.id)
      .maybeSingle();

    return {
      success:          true,
      pending:          false,
      expiresAt:        fresh?.plan_expires_at ?? null,
      autoRenew:        !!fresh?.auto_renew,
      alreadyProcessed: result.handled === "already_processed",
    };
  });

// ─────────────────────────────────────────────────────────────────────────────
// 4. Webhook handling   (replaces activateSubscriptionFromWebhook)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Verifies a Cashfree webhook signature.
 *
 *   computed = base64( HMAC_SHA256( timestamp + rawBody, webhookSecret ) )
 *
 * rawBody must be the EXACT bytes received. Parsing and re-serialising the
 * JSON changes whitespace and key order and the signature will never match.
 */
export function verifyCashfreeWebhookSignature(
  rawBody: string,
  signature: string,
  timestamp: string,
): boolean {
  if (!signature || !timestamp) return false;

  // Cashfree's docs say "use your secret key" and name the variable
  // CASHFREE_WEBHOOK_SECRET, without stating whether that is a separate
  // per-endpoint secret or the Client Secret Key reused. Rather than guess —
  // and have every payment silently fail to activate if the guess is wrong —
  // try both and log which one matched. Both values are ours, so trying the
  // second one costs nothing and reveals nothing.
  const candidates: Array<{ name: string; value?: string }> = [
    { name: "CASHFREE_WEBHOOK_SECRET", value: process.env.CASHFREE_WEBHOOK_SECRET },
    { name: "CASHFREE_CLIENT_SECRET",  value: process.env.CASHFREE_CLIENT_SECRET  },
  ];

  const usable = candidates.filter((c) => !!c.value);
  if (!usable.length) {
    console.error(
      "[cashfree-webhook] Neither CASHFREE_WEBHOOK_SECRET nor CASHFREE_CLIENT_SECRET is set — rejecting."
    );
    return false;
  }

  const received = Buffer.from(signature);

  for (const candidate of usable) {
    const computed = crypto
      .createHmac("sha256", candidate.value!)
      .update(timestamp + rawBody)
      .digest("base64");

    const expected = Buffer.from(computed);
    if (expected.length !== received.length) continue;

    if (crypto.timingSafeEqual(expected, received)) {
      // Logged once per delivery so the first real webhook tells us which
      // secret Cashfree actually signs with. Remove the fallback once known.
      console.log(`[cashfree-webhook] Signature verified using ${candidate.name}.`);
      return true;
    }
  }

  console.error(
    `[cashfree-webhook] Signature did not match any known secret ` +
    `(tried: ${usable.map((c) => c.name).join(", ")}).`
  );
  return false;
}

/** Rejects replayed webhooks. Cashfree recommends a 5-minute window. */
export function webhookTimestampIsFresh(timestamp: string, windowMs = 5 * 60_000): boolean {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return true; // non-numeric: let the signature decide
  const ms = ts < 1e12 ? ts * 1000 : ts;  // seconds or milliseconds
  return Math.abs(Date.now() - ms) <= windowMs;
}

/**
 * Processes one verified webhook event.
 * The caller MUST have verified the signature first.
 */
export async function handleCashfreeWebhook(payload: any): Promise<ActivationResult> {
  const type = String(payload?.type ?? "");
  const d    = payload?.data ?? {};

  switch (type) {
    // Mandate lifecycle: INITIALIZED -> BANK_APPROVAL_PENDING -> ACTIVE, and
    // the terminal cancellation states.
    case "SUBSCRIPTION_STATUS_CHANGED": {
      const subscriptionId = String(d?.subscription_details?.subscription_id ?? "");
      if (!subscriptionId) return { handled: "ignored", reason: "no_subscription_id" };

      const status = String(d?.subscription_details?.subscription_status ?? "").toUpperCase();

      // Customer or bank ended the mandate. Stop future debits, but do NOT
      // revoke access they have already paid for.
      if (["CUSTOMER_CANCELLED", "CANCELLED", "EXPIRED", "CARD_EXPIRED", "LINK_EXPIRED"].includes(status)) {
        const supabase = getSupabaseAdmin();
        const { data: row } = await supabase
          .from("subscriptions")
          .select("user_id")
          .eq("cashfree_subscription_id", subscriptionId)
          .maybeSingle();

        if (row) {
          await supabase
            .from("subscriptions")
            .update({
              auto_renew:        false,
              next_billing_date: null,
              updated_at:        new Date().toISOString(),
            })
            .eq("user_id", row.user_id);
          console.log(
            `[cashfree-webhook] Mandate ${status} for user ${row.user_id} — auto-renew off, ` +
            `access retained until plan_expires_at.`
          );
        }
        return { handled: "mandate_confirmed" };
      }

      // Re-read from the API rather than trusting the webhook body: the webhook
      // is a notification, the API is the source of truth.
      const fetched = await cfRequest("GET", `/subscriptions/${encodeURIComponent(subscriptionId)}`);
      if (!fetched.ok) return { handled: "ignored", reason: `fetch_failed:${fetched.code}` };

      const paymentRef = String(fetched.data?.authorization_details?.payment_id ?? subscriptionId);
      return applyActivation({ subscriptionId, subscription: fetched.data, paymentRef });
    }

    // Checkout completed — success or failure of the authorisation payment.
    case "SUBSCRIPTION_AUTH_STATUS": {
      const subscriptionId = String(d?.subscription_id ?? "");
      if (!subscriptionId) return { handled: "ignored", reason: "no_subscription_id" };

      if (String(d?.payment_status ?? "").toUpperCase() !== "SUCCESS") {
        console.warn(
          `[cashfree-webhook] Auth failed for ${subscriptionId}: ` +
          `${d?.failure_details?.failure_reason ?? "unknown"}`
        );
        return { handled: "ignored", reason: "auth_failed" };
      }

      const fetched = await cfRequest("GET", `/subscriptions/${encodeURIComponent(subscriptionId)}`);
      if (!fetched.ok) return { handled: "ignored", reason: `fetch_failed:${fetched.code}` };

      const paymentRef = String(d?.payment_id ?? fetched.data?.authorization_details?.payment_id ?? subscriptionId);
      return applyActivation({ subscriptionId, subscription: fetched.data, paymentRef });
    }

    // A scheduled renewal charge settled.
    case "SUBSCRIPTION_PAYMENT_SUCCESS": {
      const subscriptionId = String(d?.subscription_id ?? "");
      const paymentType    = String(d?.payment_type ?? "").toUpperCase();

      // AUTH payments are handled by SUBSCRIPTION_AUTH_STATUS above.
      if (paymentType !== "CHARGE") return { handled: "ignored", reason: `payment_type=${paymentType}` };

      return extendPeriodAfterCharge(
        subscriptionId,
        String(d?.payment_id ?? ""),
        Number(d?.payment_amount ?? 0),
      );
    }

    case "SUBSCRIPTION_PAYMENT_FAILED": {
      const subscriptionId = String(d?.subscription_id ?? "");
      const reason         = String(d?.failure_details?.failure_reason ?? "unknown");
      const supabase       = getSupabaseAdmin();

      const { data: row } = await supabase
        .from("subscriptions")
        .select("user_id, next_billing_date")
        .eq("cashfree_subscription_id", subscriptionId)
        .maybeSingle();

      if (!row) return { handled: "ignored", reason: "no_subscription_row" };

      // Clear the guard so the cron can try again. Cashfree already retries
      // UPI AutoPay three times at hourly intervals before this fires, so a
      // failure here means the retries are exhausted for this attempt.
      await supabase
        .from("subscriptions")
        .update({ cashfree_charge_raised_for: null, updated_at: new Date().toISOString() })
        .eq("user_id", row.user_id);

      console.error(
        `[cashfree-webhook][CHARGE_FAILED] user ${row.user_id} subscription ${subscriptionId}: ${reason}`
      );
      return { handled: "ignored", reason: `charge_failed:${reason}` };
    }

    default:
      return { handled: "ignored", reason: `unhandled_type:${type}` };
  }
}

/** Extends the paid period after a successful renewal charge. */
async function extendPeriodAfterCharge(
  subscriptionId: string,
  paymentRef: string,
  amount: number,
): Promise<ActivationResult> {
  if (!subscriptionId) return { handled: "ignored", reason: "no_subscription_id" };

  const supabase = getSupabaseAdmin();

  const { data: row } = await supabase
    .from("subscriptions")
    .select("user_id, auto_renew, canceled_at, cashfree_payment_id")
    .eq("cashfree_subscription_id", subscriptionId)
    .maybeSingle();

  if (!row) {
    console.error(
      `[cashfree][ORPHAN_CHARGE] Charge ${paymentRef} (₹${amount}) settled for subscription ` +
      `${subscriptionId} with no matching row. Manual reconciliation needed.`
    );
    return { handled: "ignored", reason: "no_subscription_row" };
  }

  if (row.cashfree_payment_id === paymentRef) return { handled: "already_processed" };

  if (row.canceled_at || !row.auto_renew) {
    console.error(
      `[cashfree][CHARGED_AFTER_CANCEL] ₹${amount} taken from user ${row.user_id} ` +
      `(payment ${paymentRef}) after they cancelled. Access NOT extended. ` +
      `This charge likely needs a manual refund.`
    );
    return { handled: "ignored", reason: "cancelled_but_charged" };
  }

  const now       = new Date();
  const expiresAt = new Date(now); expiresAt.setDate(expiresAt.getDate() + 30);

  const { error } = await supabase
    .from("subscriptions")
    .update({
      status:                     "active",
      plan_expires_at:            expiresAt.toISOString(),
      current_period_start:       now.toISOString(),
      current_period_end:         expiresAt.toISOString(),
      cashfree_payment_id:        paymentRef,
      next_billing_date:          expiresAt.toISOString(),
      cashfree_charge_raised_for: null,
      updated_at:                 now.toISOString(),
    })
    .eq("user_id", row.user_id);

  if (error) throw new Error(`Renewal update failed: ${error.message}`);

  console.log(`[cashfree] Renewal extended for user ${row.user_id} (payment ${paymentRef}, ₹${amount}).`);
  return { handled: "renewal_extended" };
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. raiseRenewalCharge   (replaces debitUserSI)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Raises ONE renewal charge, scheduled for the subscription's billing date.
 *
 * TIMING — verified against Cashfree's cut-off table:
 *   UPI AutoPay same-day debit is "Not Allowed" in every row of that table.
 *   T+1 is the earliest and only when raised before 21:00.
 *   T+2 .. T+14 are always allowed; T+15 is not.
 *
 * So this must be called AT LEAST one day before next_billing_date, and the
 * cron that calls it must run before 21:00 IST.
 */
export async function raiseRenewalCharge(
  userId: string,
): Promise<{ success: boolean; error?: string; scheduledFor?: string }> {
  const supabase = getSupabaseAdmin();

  const { data: sub } = await supabase
    .from("subscriptions")
    .select("cashfree_subscription_id, plan, next_billing_date, canceled_at, cashfree_charge_raised_for")
    .eq("user_id", userId)
    .eq("auto_renew", true)
    .maybeSingle();

  if (!sub?.cashfree_subscription_id) {
    console.warn(`[raiseRenewalCharge] No Cashfree mandate for user ${userId}. Clearing auto_renew.`);
    await supabase
      .from("subscriptions")
      .update({ auto_renew: false, next_billing_date: null, updated_at: new Date().toISOString() })
      .eq("user_id", userId);
    return { success: false, error: "No active mandate." };
  }

  if (sub.canceled_at)        return { success: false, error: "Subscription is cancelled." };
  if (!sub.next_billing_date) return { success: false, error: "No billing date set." };

  const planInfo = PLAN_CATALOG[sub.plan as string];
  if (!planInfo) return { success: false, error: `Unknown plan: ${sub.plan}` };

  const billingDate = new Date(sub.next_billing_date);

  // Guard against raising the same charge twice. Cashfree charges settle a day
  // or more after being raised, so "already raised" is a state that has to be
  // recorded explicitly — the PayU trick of nudging next_billing_date forward
  // cannot express it.
  if (
    sub.cashfree_charge_raised_for &&
    new Date(sub.cashfree_charge_raised_for).getTime() === billingDate.getTime()
  ) {
    return { success: false, error: "Charge already raised for this billing date." };
  }

  // Earliest permitted debit is tomorrow.
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(12, 0, 0, 0);

  const scheduleFor = billingDate.getTime() > tomorrow.getTime() ? billingDate : tomorrow;

  if (scheduleFor.getTime() > tomorrow.getTime()) {
    const daysAhead = Math.ceil((scheduleFor.getTime() - Date.now()) / 86_400_000);
    if (daysAhead > 14) {
      return { success: false, error: `Billing date is ${daysAhead} days away; Cashfree allows at most 14.` };
    }
  } else if (billingDate.getTime() < tomorrow.getTime()) {
    console.warn(
      `[raiseRenewalCharge] user ${userId} billing date ${sub.next_billing_date} has passed; ` +
      `UPI AutoPay cannot debit same-day, scheduling for tomorrow instead.`
    );
  }

  // Deterministic payment_id, derived from the billing date. Cashfree rejects a
  // duplicate payment_id, which makes a repeated cron run harmless by itself —
  // the database guard above is belt, this is braces.
  const datePart  = scheduleFor.toISOString().slice(0, 10).replace(/-/g, "");
  const paymentId = `mp_chg_${userId.replace(/-/g, "").slice(0, 10)}_${datePart}`;

  // Claim BEFORE calling Cashfree. If the call then fails, the failure webhook
  // or the next successful run clears the guard. Claiming after the call would
  // leave a window where two runs both charge.
  const { data: claimed } = await supabase
    .from("subscriptions")
    .update({ cashfree_charge_raised_for: billingDate.toISOString(), updated_at: new Date().toISOString() })
    .eq("user_id", userId)
    .eq("auto_renew", true)
    .or(`cashfree_charge_raised_for.is.null,cashfree_charge_raised_for.neq.${billingDate.toISOString()}`)
    .select("user_id");

  if (!claimed?.length) {
    return { success: false, error: "Charge already claimed by a concurrent run." };
  }

  const charged = await cfRequest(
    "POST",
    "/subscriptions/pay",
    {
      subscription_id:       sub.cashfree_subscription_id,
      payment_id:            paymentId,
      payment_type:          "CHARGE",
      payment_amount:        planInfo.amount,
      payment_remarks:       `Monthly_renewal_${sub.plan}`.replace(/[^A-Za-z0-9._-]/g, "_"),
      payment_schedule_date: istIso(scheduleFor),
    },
    paymentId,
  );

  if (!charged.ok) {
    // Release the claim so the next run can retry.
    await supabase
      .from("subscriptions")
      .update({ cashfree_charge_raised_for: null, updated_at: new Date().toISOString() })
      .eq("user_id", userId);

    console.error(
      `[raiseRenewalCharge] user ${userId}: ${charged.code} ${charged.message}`
    );
    return { success: false, error: `${charged.code}: ${charged.message}` };
  }

  console.log(
    `[raiseRenewalCharge] Raised ₹${planInfo.amount} for user ${userId}, ` +
    `scheduled ${istIso(scheduleFor)} (payment ${paymentId}).`
  );

  return { success: true, scheduledFor: istIso(scheduleFor) };
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. cancelCashfreeMandate   (replaces revokePayUMandate)
// ─────────────────────────────────────────────────────────────────────────────

async function cancelCashfreeMandate(
  subscriptionId: string,
): Promise<{ success: boolean; error?: string }> {
  const res = await cfRequest(
    "POST",
    `/subscriptions/${encodeURIComponent(subscriptionId)}/manage`,
    { subscription_id: subscriptionId, action: "CANCEL" },
    `cxl_${subscriptionId}_${Date.now()}`,
  );

  if (!res.ok) return { success: false, error: `${res.code}: ${res.message}` };
  return { success: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. cancelSubscription
//    Structure preserved from the PayU version — only the revoke call changed.
// ─────────────────────────────────────────────────────────────────────────────

export const cancelSubscription = createServerFn({ method: "POST" })
  .handler(async () => {
    const supabase = getSupabase();
    const { data: { user }, error } = await supabase.auth.getUser();
    if (error || !user) throw new Error("Unauthorized. Please sign in.");

    const { data: sub } = await supabase
      .from("subscriptions")
      .select("auto_renew, canceled_at, plan_expires_at")
      .eq("user_id", user.id)
      .single();

    if (!sub) throw new Error("No subscription found.");

    if (sub.canceled_at) {
      return { success: true, accessUntil: sub.plan_expires_at, alreadyCancelled: true };
    }

    if (!sub.auto_renew) {
      throw new Error("Auto-renewal isn't active on this subscription — nothing to cancel.");
    }

    const { data: claimed, error: claimError } = await supabase
      .from("subscriptions")
      .update({
        auto_renew:                 false,
        canceled_at:                new Date().toISOString(),
        next_billing_date:          null,
        cashfree_charge_raised_for: null,
        updated_at:                 new Date().toISOString(),
      })
      .eq("user_id", user.id)
      .is("canceled_at", null)
      .select("cashfree_subscription_id, plan_expires_at");

    if (claimError) throw new Error(`Cancellation failed: ${claimError.message}`);

    if (!claimed?.length) {
      return { success: true, accessUntil: sub.plan_expires_at, alreadyCancelled: true };
    }

    const won = claimed[0];

    if (won.cashfree_subscription_id) {
      const revoke = await cancelCashfreeMandate(won.cashfree_subscription_id);
      if (!revoke.success) {
        // Auto-renew is already off in our database, so no further charge will
        // be raised by us. Logged loudly because the mandate still exists at
        // the bank and should be cleared by hand.
        console.error(
          `[cancelSubscription][MANDATE_NOT_REVOKED] user ${user.id} ` +
          `subscription ${won.cashfree_subscription_id}: ${revoke.error}`
        );
      }
    }

    return { success: true, accessUntil: won.plan_expires_at };
  });

// ─────────────────────────────────────────────────────────────────────────────
// 8. downgradeToFreePlan
//    Unchanged except that the Cashfree mandate reference is cleared too.
// ─────────────────────────────────────────────────────────────────────────────

export async function downgradeToFreePlan(
  userId: string,
): Promise<{ success: boolean; error?: string }> {
  const supabase = getSupabaseAdmin();

  const { data: freePlan } = await supabase
    .from("plans")
    .select("id")
    .eq("name", "trial")
    .maybeSingle();

  if (!freePlan) {
    return { success: false, error: "Default free-tier plan row not found — skipping downgrade." };
  }

  const { error } = await supabase
    .from("subscriptions")
    .update({
      plan:                       "starter",
      plan_id:                    freePlan.id,
      status:                     "active",
      plan_expires_at:            null,
      cashfree_subscription_id:   null,
      cashfree_charge_raised_for: null,
      auto_renew:                 false,
      next_billing_date:          null,
      updated_at:                 new Date().toISOString(),
    })
    .eq("user_id", userId);

  if (error) return { success: false, error: error.message };
  return { success: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// SANDBOX CHECKLIST — none of this is verified until every line is ticked.
//
//  1. ₹1 authorisation is ACCEPTED on UPI AutoPay.
//     This is the whole reason for the migration. Cashfree's spec says the
//     minimum for UPI and cards is ₹1, but every webhook example in their docs
//     shows ₹2. If ₹1 is rejected, the trial price is a business decision for
//     Akshar's senior, not a code change.
//
//  2. Mandate reaches ACTIVE (not stuck in BANK_APPROVAL_PENDING).
//
//  3. Webhook signature verification passes against a real delivery.
//     Note: the raw body must be untouched. Any middleware that parses JSON
//     before the handler sees it will break this silently.
//
//  4. A charge scheduled for T+1 is accepted and settles.
//
//  5. CANCEL on the manage endpoint returns success and the mandate really
//     stops. This is the specific thing PayU's bank asked us to demonstrate.
//
//  6. Re-running verifyCashfreeSubscription twice does not double-extend.
//
//  7. The webhook and the browser return arriving together do not both apply.
// ─────────────────────────────────────────────────────────────────────────────
