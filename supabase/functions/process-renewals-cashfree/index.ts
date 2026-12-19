// ============================================================================
// Supabase Edge Function: process-renewals  (Cashfree)
//
// Replaces the PayU version.
// Schedule: daily via pg_cron — MUST run before 21:00 IST (see TIMING below).
//
// ─────────────────────────────────────────────────────────────────────────────
// TIMING — the rule that forces this rewrite
//
// Verified against Cashfree's charge cut-off table
// (docs: payments/subscription/charge):
//
//   Charge raised T, scheduled null  -> UPI AutoPay: Not Allowed
//   Charge raised T, scheduled T     -> UPI AutoPay: Not Allowed
//   Charge raised T 00:00-20:59, scheduled T+1  -> Raised on T+1   ✅
//   Charge raised T 21:00-23:59, scheduled T+1  -> Not Allowed
//   Charge raised T, scheduled T+2..T+14        -> Raised on T+n   ✅
//   Charge raised T, scheduled T+15             -> Not Allowed
//
// UPI AutoPay can NEVER be debited same-day. PayU's si_create_auto_debit was
// effectively immediate, so the old cron looked for next_billing_date <= now.
// Ported unchanged, every renewal would have been rejected.
//
// This version looks AHEAD and schedules the debit for the billing date.
//
// ─────────────────────────────────────────────────────────────────────────────
// BUG FIXED HERE (pre-existing, NOT introduced by the Cashfree work)
//
// The PayU version selected:    .eq("status", "active")
//
// Live subscriptions are 'active' OR 'trialing'. Every ₹1 trial customer sits
// at status='trialing' until their first full charge. The old query could
// never see them, so the day-7 conversion charge was never raised for anyone
// on a trial.
//
// This was invisible until now because no PayU mandate ever activated, so
// nothing was being charged anyway. On Cashfree it would have become silent
// revenue loss that looked like everything was working.
//
// Fixed below with: .in("status", ["active", "trialing"])
//
// ─────────────────────────────────────────────────────────────────────────────
// SECRETS (Supabase → Project Settings → Edge Functions → Secrets)
//   CASHFREE_CLIENT_ID
//   CASHFREE_CLIENT_SECRET
//   CASHFREE_ENV              "sandbox" | "production"
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY
//
// STATUS: NOT DEPLOYED, NOT VERIFIED.
// ============================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL              = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CASHFREE_CLIENT_ID        = Deno.env.get("CASHFREE_CLIENT_ID")!;
const CASHFREE_CLIENT_SECRET    = Deno.env.get("CASHFREE_CLIENT_SECRET")!;
const CASHFREE_ENV              = Deno.env.get("CASHFREE_ENV") ?? "sandbox";

const CF_API_VERSION = "2026-01-01";
const CF_BASE = CASHFREE_ENV === "production"
  ? "https://api.cashfree.com/pg"
  : "https://sandbox.cashfree.com/pg";

const PLAN_CATALOG: Record<string, { amount: number; productinfo: string }> = {
  growth:     { amount: 499, productinfo: "Medipost Growth Plan"     },
  pro_clinic: { amount: 999, productinfo: "Medipost Pro Clinic Plan" },
};

/** Live subscriptions are 'active' OR 'trialing'. Never gate on 'active' alone. */
const LIVE_STATUSES = ["active", "trialing"];

/** Cashfree allows a charge to be scheduled 1 to 14 days ahead. */
const LOOKAHEAD_DAYS  = 2;
const MAX_SCHEDULE_AHEAD_DAYS = 14;

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// ── IST timestamp, the format Cashfree expects ──────────────────────────────
function istIso(d: Date): string {
  const ist = new Date(d.getTime() + 5.5 * 3600_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}` +
    `T${pad(ist.getUTCHours())}:${pad(ist.getUTCMinutes())}:${pad(ist.getUTCSeconds())}+05:30`
  );
}

/** Current hour in IST. Used to honour the 21:00 cut-off. */
function istHour(d = new Date()): number {
  return new Date(d.getTime() + 5.5 * 3600_000).getUTCHours();
}

// ── Raise one charge ────────────────────────────────────────────────────────

async function raiseCharge(sub: {
  user_id: string;
  plan: string;
  cashfree_subscription_id: string;
  next_billing_date: string;
}): Promise<{ success: boolean; error?: string; scheduledFor?: string }> {
  const planInfo = PLAN_CATALOG[sub.plan];
  if (!planInfo) return { success: false, error: `Unknown plan: ${sub.plan}` };

  const billingDate = new Date(sub.next_billing_date);

  // Earliest permitted debit is tomorrow — never today.
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(12, 0, 0, 0);

  const scheduleFor = billingDate.getTime() > tomorrow.getTime() ? billingDate : tomorrow;

  const daysAhead = Math.ceil((scheduleFor.getTime() - Date.now()) / 86_400_000);
  if (daysAhead > MAX_SCHEDULE_AHEAD_DAYS) {
    return { success: false, error: `Billing date ${daysAhead} days away; max is ${MAX_SCHEDULE_AHEAD_DAYS}.` };
  }

  if (billingDate.getTime() < tomorrow.getTime()) {
    console.warn(
      `[process-renewals] user ${sub.user_id}: billing date ${sub.next_billing_date} already ` +
      `reached. UPI AutoPay cannot debit same-day — scheduling for tomorrow. ` +
      `Customer gets one extra day of access.`
    );
  }

  // Deterministic payment_id derived from the scheduled date. Cashfree rejects
  // duplicates, so a repeated run cannot double-charge even if the database
  // guard below were somehow bypassed.
  const datePart  = scheduleFor.toISOString().slice(0, 10).replace(/-/g, "");
  const paymentId = `mp_chg_${sub.user_id.replace(/-/g, "").slice(0, 10)}_${datePart}`;

  // Claim BEFORE calling Cashfree. Claiming afterwards would leave a window in
  // which two concurrent runs both charge the customer.
  const { data: claimed } = await supabase
    .from("subscriptions")
    .update({
      cashfree_charge_raised_for: billingDate.toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("user_id", sub.user_id)
    .eq("auto_renew", true)
    .is("canceled_at", null)
    .or(`cashfree_charge_raised_for.is.null,cashfree_charge_raised_for.neq.${billingDate.toISOString()}`)
    .select("user_id");

  if (!claimed?.length) {
    return { success: false, error: "Already claimed by a concurrent run." };
  }

  try {
    const res = await fetch(`${CF_BASE}/subscriptions/pay`, {
      method: "POST",
      headers: {
        "accept":            "application/json",
        "content-type":      "application/json",
        "x-api-version":     CF_API_VERSION,
        "x-client-id":       CASHFREE_CLIENT_ID,
        "x-client-secret":   CASHFREE_CLIENT_SECRET,
        "x-idempotency-key": paymentId,
      },
      body: JSON.stringify({
        subscription_id:       sub.cashfree_subscription_id,
        payment_id:            paymentId,
        payment_type:          "CHARGE",
        payment_amount:        planInfo.amount,
        payment_remarks:       `Monthly_renewal_${sub.plan}`.replace(/[^A-Za-z0-9._-]/g, "_"),
        payment_schedule_date: istIso(scheduleFor),
      }),
    });

    const text = await res.text();

    if (!res.ok) {
      // Release the claim so the next run retries.
      await supabase
        .from("subscriptions")
        .update({ cashfree_charge_raised_for: null, updated_at: new Date().toISOString() })
        .eq("user_id", sub.user_id);

      let code = `http_${res.status}`;
      let msg  = text.slice(0, 300);
      try {
        const j = JSON.parse(text);
        code = String(j?.code ?? code);
        msg  = String(j?.message ?? msg);
      } catch { /* keep raw */ }

      console.error(`[process-renewals] Charge failed for user ${sub.user_id}: ${code} ${msg}`);
      return { success: false, error: `${code}: ${msg}` };
    }

    console.log(
      `[process-renewals] Raised ₹${planInfo.amount} for user ${sub.user_id}, ` +
      `scheduled ${istIso(scheduleFor)} (payment ${paymentId}).`
    );
    return { success: true, scheduledFor: istIso(scheduleFor) };
  } catch (e: any) {
    await supabase
      .from("subscriptions")
      .update({ cashfree_charge_raised_for: null, updated_at: new Date().toISOString() })
      .eq("user_id", sub.user_id);

    console.error(`[process-renewals] Network error for user ${sub.user_id}:`, e?.message ?? e);
    return { success: false, error: e?.message ?? "Network error" };
  }
}

// ── Entry point ─────────────────────────────────────────────────────────────

Deno.serve(async (_req) => {
  try {
    const now    = new Date();
    const nowIso = now.toISOString();

    // Cashfree will not accept a T+1 charge raised at or after 21:00 IST.
    // Refuse to run rather than burn the claim on calls that are guaranteed
    // to be rejected.
    const hour = istHour(now);
    if (hour >= 21) {
      console.error(
        `[process-renewals] Aborting: it is ${hour}:xx IST and Cashfree rejects T+1 charges ` +
        `raised after 21:00. Reschedule this cron earlier in the day.`
      );
      return new Response(
        JSON.stringify({ success: false, skipped: "after_cutoff", istHour: hour }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    // Look AHEAD, because the debit has to be scheduled for a future date.
    const lookahead = new Date(now);
    lookahead.setDate(lookahead.getDate() + LOOKAHEAD_DAYS);

    const { data: due, error } = await supabase
      .from("subscriptions")
      .select("user_id, plan, cashfree_subscription_id, next_billing_date, cashfree_charge_raised_for")
      .eq("auto_renew", true)
      // FIX (pre-existing bug): the PayU version used .eq("status","active"),
      // which silently excluded every trialing customer and meant the day-7
      // conversion charge was never raised for anyone on a ₹1 trial.
      .in("status", LIVE_STATUSES)
      .is("canceled_at", null)
      .not("cashfree_subscription_id", "is", null)
      .lte("next_billing_date", lookahead.toISOString());

    if (error) throw new Error(`Query failed: ${error.message}`);

    let successCount = 0;
    let failCount    = 0;
    let skipped      = 0;

    for (const sub of due ?? []) {
      // Skip anything already raised for this exact billing date.
      if (
        sub.cashfree_charge_raised_for &&
        new Date(sub.cashfree_charge_raised_for).getTime() ===
          new Date(sub.next_billing_date).getTime()
      ) {
        skipped++;
        continue;
      }

      const result = await raiseCharge(sub as any);
      result.success ? successCount++ : failCount++;
    }

    console.log(
      `[process-renewals] Due: ${due?.length ?? 0}. Raised: ${successCount}, ` +
      `Failed: ${failCount}, Already raised: ${skipped}.`
    );

    // ── Downgrade expired non-renewing subscriptions ─────────────────────────
    // Unchanged in intent from the PayU version, with the mandate column
    // swapped. Note this deliberately does NOT touch anyone whose charge is
    // raised and still settling.
    const { data: expired } = await supabase
      .from("subscriptions")
      .select("user_id")
      .in("plan", ["growth", "pro_clinic"])
      .lte("plan_expires_at", nowIso)
      .or("auto_renew.eq.false,cashfree_subscription_id.is.null");

    if (expired?.length) {
      const { data: starterPlan } = await supabase
        .from("plans")
        .select("id")
        .eq("name", "starter")
        .maybeSingle();

      for (const sub of expired) {
        await supabase
          .from("subscriptions")
          .update({
            plan:            "starter",
            plan_id:         starterPlan?.id,
            plan_expires_at: null,
            auto_renew:      false,
            status:          "active",
            updated_at:      nowIso,
          })
          .eq("user_id", sub.user_id);

        console.log(`[process-renewals] Downgraded expired user ${sub.user_id} to starter.`);
      }
    }

    return new Response(
      JSON.stringify({
        success:   true,
        due:       due?.length ?? 0,
        raised:    successCount,
        failed:    failCount,
        skipped,
        downgraded: expired?.length ?? 0,
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  } catch (e: any) {
    console.error("[process-renewals] Error:", e?.message ?? e);
    return new Response(
      JSON.stringify({ success: false, error: e?.message ?? "unknown" }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }
});
