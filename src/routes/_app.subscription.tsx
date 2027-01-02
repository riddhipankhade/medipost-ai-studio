/**
 * src/routes/_app.subscription.tsx — Cashfree
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT CHANGED FROM THE PAYU VERSION
 *
 * Everything below the checkout call is untouched: plan cards, voucher UI,
 * cancel dialog, current-plan banner, GTM events, copy. Only the payment
 * mechanism is swapped.
 *
 *   PayU                                  Cashfree
 *   ────────────────────────────────────  ──────────────────────────────────
 *   jssdk.payu.in/bolt/bolt.min.js        sdk.cashfree.com/js/v3/cashfree.js
 *   window.bolt.launch({ 20 fields })     cashfree.subscriptionsCheckout({ 1 })
 *   createPayUHash                        createCashfreeSubscription
 *   verifyPayUPayment (reverse hash)      verifyCashfreeSubscription (API read)
 *   responseHandler callback              promise + return_url + webhook
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THREE WAYS A PAYMENT CAN COME BACK, AND WHY ALL THREE ARE HANDLED
 *
 * 1. The modal promise resolves — the normal desktop path.
 * 2. The browser is redirected to return_url with ?cf_sub=... — happens when
 *    the modal can't be used (in-app browsers, some mobile webviews). The
 *    mount effect below picks this up.
 * 3. Neither — the customer approves in GPay and never comes back. Only the
 *    server-side webhook saves this one. It is the single most common way
 *    PayU payments went missing, so the UI deliberately does not treat its
 *    own callback as the source of truth.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY ACTIVATION CAN BE "PENDING"
 *
 * A UPI AutoPay mandate goes INITIALIZED -> BANK_APPROVAL_PENDING -> ACTIVE.
 * The customer's money moves at the first step; the bank confirms the mandate
 * at the last, usually within a minute. So right after checkout the server may
 * legitimately answer "paid, mandate not confirmed yet". We poll rather than
 * showing a failure, because telling someone a payment failed when it didn't
 * is worse than making them wait ten seconds.
 *
 * STATUS: NOT DEPLOYED, NOT VERIFIED.
 *
 * PREREQUISITE: medipostai.com must be whitelisted in the Cashfree dashboard
 * (Developers -> Payment Gateway -> Whitelisting) or the SDK refuses to open.
 */

import { createFileRoute } from "@tanstack/react-router";
import { useState, useEffect, useRef } from "react";
import { toast } from "sonner";
import { Check, Zap, Crown, Building2, Loader2, Tag, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { SpotlightCard } from "@/components/landing/spotlight-card";
import { ShineSweep, GlowHalo } from "@/components/landing/shine-sweep";
import { cn } from "@/lib/utils";
import {
  createCashfreeSubscription,
  verifyCashfreeSubscription,
  cancelSubscription,
} from "@/lib/api/payment.functions.cashfree";
import { validateVoucher } from "@/lib/api/voucher.functions";
import { useSubscription } from "@/lib/use-subscription";
import { growthButtonLabel, GROWTH_TRIAL_SUPPORTING_TEXT } from "@/lib/growth-trial-copy";
import { useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/lib/supabase";

function pushEvent(event: string, params: Record<string, unknown> = {}) {
  (window as any).dataLayer = (window as any).dataLayer || [];
  (window as any).dataLayer.push({ event, ...params });
}

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString("en-IN", {
    day: "numeric", month: "long", year: "numeric",
  });
}

export const Route = createFileRoute("/_app/subscription")({
  component: SubscriptionPage,
});

// ─────────────────────────────────────────────────────────────────────────────
// Cashfree JS SDK
// ─────────────────────────────────────────────────────────────────────────────

declare global {
  interface Window {
    Cashfree?: (config: { mode: "sandbox" | "production" }) => {
      subscriptionsCheckout: (opts: {
        subsSessionId: string;
        redirectTarget?: "_self" | "_blank" | "_top" | "_modal" | HTMLElement;
      }) => Promise<{
        error?: { message?: string };
        redirect?: boolean;
        paymentDetails?: { paymentMessage?: string };
      }>;
    };
  }
}

const CASHFREE_SDK_URL = "https://sdk.cashfree.com/js/v3/cashfree.js";

function loadCashfreeSdk(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (window.Cashfree) { resolve(); return; }

    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${CASHFREE_SDK_URL}"]`
    );
    if (existing) {
      // Another call is already loading it — wait for that one rather than
      // injecting a second copy.
      existing.addEventListener("load", () => resolve());
      existing.addEventListener("error", () => reject(new Error("Failed to load Cashfree SDK")));
      return;
    }

    const script = document.createElement("script");
    script.src    = CASHFREE_SDK_URL;
    script.async  = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Failed to load Cashfree SDK"));
    document.body.appendChild(script);
  });
}

const PAID_PLANS = ["growth", "pro_clinic"];

const PLANS = [
  {
    key:         "starter",
    name:        "Starter",
    price:       0,
    period:      "/month",
    description: "For clinicians exploring AI-powered content creation.",
    icon:        Zap,
    popular:     false,
    free:        true,
    gens:        "10 posts / month",
    features: [
      "AI post generation — every format except Template Studio",
      "10 Indian languages (Hindi, Tamil, Bengali & more)",
      "Standard tone only",
      "General Public audience only",
      "Medipost branding watermark",
    ],
  },
  {
    key:         "growth",
    name:        "Growth",
    price:       499,
    period:      "/month",
    description: "For active clinicians building their personal brand.",
    icon:        Crown,
    popular:     true,
    free:        false,
    gens:        "60 posts / month",
    features: [
      "Template Studio unlocked",
      "Platform-specific optimization (LinkedIn, Instagram)",
      "All tones & audience targeting unlocked",
      "10 Indian languages (Hindi, Tamil, Bengali & more)",
      "No watermark",
    ],
  },
  {
    key:         "pro_clinic",
    name:        "Pro Clinic",
    price:       999,
    period:      "/month",
    description: "For multi-clinician clinics and hospital marketing teams.",
    icon:        Building2,
    popular:     false,
    free:        false,
    gens:        "200 posts / month",
    features: [
      "Everything in Growth",
      "Multi-brand / clinic support",
      "Bulk post generation",
      "Priority AI quality (better outputs)",
      "Priority support",
    ],
  },
];

type AppliedVoucher = {
  code: string;
  discountPercentage: number;
  applicablePlans: string[];
};

function formatPrice(amount: number) {
  if (amount === 0) return "Free";
  return `₹${amount.toLocaleString("en-IN")}`;
}

function SubscriptionPage() {
  const queryClient             = useQueryClient();
  const [payingPlan, setPaying] = useState<string | null>(null);
  const [userId, setUserId]     = useState<string | undefined>(undefined);
  const [confirming, setConfirming] = useState(false);

  const [voucherInput,    setVoucherInput]   = useState("");
  const [applyingVoucher, setApplyingVoucher] = useState(false);
  const [appliedVoucher,  setAppliedVoucher]  = useState<AppliedVoucher | null>(null);

  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const [cancelling,       setCancelling]       = useState(false);

  // Guards against the return-url effect and the modal promise both confirming
  // the same checkout.
  const confirmedRef = useRef<string | null>(null);

  useEffect(() => {
    supabase.auth.getUser().then(({ data }) => setUserId(data.user?.id));
  }, []);

  const { data: sub, isLoading } = useSubscription(userId);

  const isPaid = sub
    ? PAID_PLANS.includes(sub.plan) &&
      !!sub.plan_expires_at &&
      new Date(sub.plan_expires_at) > new Date()
    : false;

  const isCancelled       = !!sub?.canceled_at;
  const canCancel         = isPaid && !!sub?.auto_renew && !isCancelled;
  const currentPlanName   = isPaid ? sub?.plan : "starter";

  // ───────────────────────────────────────────────────────────────────────────
  // Confirmation, with polling for the BANK_APPROVAL_PENDING window
  // ───────────────────────────────────────────────────────────────────────────

  async function confirmSubscription(
    subscriptionId: string,
    opts: { voucherCode?: string; startTrial?: boolean; planKey?: string } = {},
  ) {
    if (confirmedRef.current === subscriptionId) return;
    confirmedRef.current = subscriptionId;

    setConfirming(true);

    // Up to ~30s. UPI AutoPay mandates normally confirm within a minute, and
    // the webhook is the backstop if the customer closes the tab first.
    const MAX_ATTEMPTS = 10;
    const DELAY_MS     = 3000;

    try {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const result = await verifyCashfreeSubscription({
          data: { subscriptionId, voucherCode: opts.voucherCode },
        });

        if (result.success) {
          if (opts.planKey === "growth") {
            pushEvent("started_growth_plan", {
              plan_name: "Growth Plan",
              value:     opts.startTrial ? 1 : 499,
              currency:  "INR",
            });
          }

          if (!result.alreadyProcessed) {
            toast.success(
              opts.startTrial
                ? "Trial started! You'll be charged ₹499 automatically after 7 days."
                : "Plan activated — welcome aboard."
            );
          }

          setAppliedVoucher(null);
          queryClient.invalidateQueries({ queryKey: ["subscription", userId] });
          return;
        }

        if (!result.pending) {
          toast.error(result.message ?? "Payment was not completed.");
          return;
        }

        if (attempt < MAX_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, DELAY_MS));
        }
      }

      // Still pending after 30s. The payment is NOT lost — the webhook will
      // apply it server-side. Say so plainly instead of implying failure.
      toast.info(
        "Your bank is still confirming the mandate. This can take a few minutes — " +
        "your plan will activate automatically, no need to pay again."
      );
      queryClient.invalidateQueries({ queryKey: ["subscription", userId] });
    } catch (e: any) {
      // Never surface a provider or parser error to a customer.
      console.error("[subscription] confirm failed:", e?.message ?? e);
      toast.error("We couldn't confirm your payment just yet. Please refresh in a minute.");
    } finally {
      setConfirming(false);
      setPaying(null);
    }
  }

  // Return-url path: Cashfree sends the customer back to
  // /subscription?cf_sub=<subscription_id> when the modal can't be used.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const cfSub  = params.get("cf_sub");
    if (!cfSub) return;

    // Clean the URL so a refresh doesn't re-trigger this.
    params.delete("cf_sub");
    const clean = params.toString();
    window.history.replaceState(
      {}, "",
      window.location.pathname + (clean ? `?${clean}` : "")
    );

    confirmSubscription(cfSub);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // On mobile the customer pays in the system browser and comes back to the
  // app, which never sees the return URL. The webhook has already granted
  // access server-side by then, so all this needs to do is re-read the
  // subscription when the app regains focus — otherwise they return to a page
  // still showing the old plan and reasonably conclude the payment failed.
  useEffect(() => {
    if (!userId) return;

    const refresh = () => {
      if (document.visibilityState === "visible") {
        queryClient.invalidateQueries({ queryKey: ["subscription", userId] });
      }
    };

    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [userId, queryClient]);

  // ───────────────────────────────────────────────────────────────────────────

  async function handleCancelSubscription() {
    setCancelling(true);
    try {
      await cancelSubscription();
      toast.success(
        sub?.plan_expires_at
          ? `Auto-renewal cancelled. You'll keep Growth access until ${formatDate(sub.plan_expires_at)}, then move to the Free plan — no more charges.`
          : "Auto-renewal cancelled — no more charges."
      );
      setCancelDialogOpen(false);
      queryClient.invalidateQueries({ queryKey: ["subscription", userId] });
    } catch (e: any) {
      toast.error(e?.message ?? "Could not cancel subscription. Please try again.");
    } finally {
      setCancelling(false);
    }
  }

  async function handleApplyVoucher() {
    if (!voucherInput.trim()) return;
    setApplyingVoucher(true);
    try {
      const result = await validateVoucher({ data: { code: voucherInput.trim() } });
      setAppliedVoucher(result);
      toast.success(`Voucher applied! ${result.discountPercentage}% off on ${result.applicablePlans.join(", ")} plan${result.applicablePlans.length > 1 ? "s" : ""}.`);
      setVoucherInput("");
    } catch (e: any) {
      toast.error(e?.message ?? "Invalid voucher code.");
    } finally {
      setApplyingVoucher(false);
    }
  }

  function clearVoucher() {
    setAppliedVoucher(null);
    setVoucherInput("");
  }

  function getDiscountedPrice(plan: typeof PLANS[0]): { original: number; final: number; discounted: boolean } {
    if (!plan.free && appliedVoucher && appliedVoucher.applicablePlans.includes(plan.key)) {
      const discount = plan.price * (appliedVoucher.discountPercentage / 100);
      return { original: plan.price, final: Math.max(1, plan.price - discount), discounted: true };
    }
    return { original: plan.price, final: plan.price, discounted: false };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Checkout
  // ───────────────────────────────────────────────────────────────────────────

  async function handleUpgrade(planKey: string, startTrial = false) {
    setPaying(planKey);
    try {
      const voucherCode = !startTrial && appliedVoucher?.applicablePlans.includes(planKey)
        ? appliedVoucher.code
        : undefined;

      const params = await createCashfreeSubscription({
        data: { planKey, voucherCode, startTrial },
      });

      await loadCashfreeSdk();
      if (!window.Cashfree) throw new Error("Cashfree SDK not available. Please try again.");

      const cashfree = window.Cashfree({ mode: params.mode as "sandbox" | "production" });

      // Checkout target depends on where we are running.
      //
      // Browser  -> "_modal". Keeps the customer on this page and the promise
      //             below tells us when they are done.
      //
      // Capacitor-> "_self". The modal does not work inside the Android/iOS
      //             WebView: observed in production on 12 Dec, the subscription
      //             was created correctly but the checkout page reported
      //             "subs_session_id is not present or is invalid", twice.
      //             The session never reached Cashfree's page.
      //
      //             With "_self" the WebView navigates to the checkout
      //             directly. If Capacitor hands the external URL to the system
      //             browser instead, the customer still pays and the webhook
      //             activates them server-side, so the flow completes either
      //             way — they just need to return to the app and refresh.
      const isNative = Boolean((window as any).Capacitor?.isNativePlatform?.());

      // ── Native: hand the whole checkout to the system browser ─────────────
      //
      // The Cashfree SDK cannot run inside a Capacitor WebView. Verified on a
      // real Android device, 16 Dec, production: the SDK loads, the session is
      // valid and 172 characters long, and subscriptionsCheckout() returns
      // { redirect: true } — its documented "I can't open here, handing off to
      // the system browser" signal. That handoff then loses the session, and
      // Cashfree's page reports "subs_session_id is not present or is invalid".
      //
      // So we don't let the SDK run here at all. /pay runs it in a real
      // browser, where it behaves exactly as it does on desktop.
      //
      // Activation does not depend on the customer coming back: the Cashfree
      // webhook grants access server-side. The focus listener below just
      // refreshes the view for someone who does return.
      if (isNative) {
        const payUrl =
          `${window.location.origin}/pay` +
          `?s=${encodeURIComponent(params.subscriptionSessionId)}` +
          `&mode=${encodeURIComponent(params.mode)}`;

        // Open /pay in a real browser (Custom Tab) via @capacitor/browser.
        // window.open(url, "_system") is a Cordova convention Capacitor does not
        // honour, so the handoff silently failed and the SDK broke in the
        // WebView. Browser.open runs /pay in a proper browser where the Cashfree
        // SDK works exactly as it does on desktop.
        const { Browser } = await import("@capacitor/browser");
        await Browser.open({ url: payUrl });

        toast.info("Complete your payment in the browser", {
          description: "Come back to the app afterwards — your plan activates automatically.",
          duration: 8000,
        });

        setPaying(null);
        return;
      }

      // ── TEMPORARY DIAGNOSTIC — remove once the native checkout works ──────
      //
      // The Android app reports "subs_session_id is not present or is invalid"
      // while the same code works in a desktop browser. The subscription IS
      // created server-side (confirmed in the Cashfree dashboard), so the
      // failure is in handing the session to the SDK inside the WebView.
      //
      // USB debugging is not available here, so this reports the state to the
      // screen instead. alert() is deliberate: it is the one thing guaranteed
      // to be visible and screenshot-able inside a Capacitor WebView.
      const diag = (stage: string, extra?: unknown) => {
        if (!isNative) return;
        const cap = (window as any).Capacitor;
        const lines = [
          `STAGE: ${stage}`,
          `platform: ${cap?.getPlatform?.() ?? "unknown"}`,
          `sdkLoaded: ${Boolean((window as any).Cashfree)}`,
          `mode: ${params.mode}`,
          `sessionLen: ${params.subscriptionSessionId?.length ?? 0}`,
          `sessionHead: ${String(params.subscriptionSessionId).slice(0, 18)}`,
          `subId: ${params.subscriptionId}`,
          `origin: ${window.location.origin}`,
          extra !== undefined ? `result: ${JSON.stringify(extra)?.slice(0, 500)}` : "",
        ].filter(Boolean);
        // eslint-disable-next-line no-alert
        alert(lines.join("\n"));
      };

      diag("before subscriptionsCheckout");

      // Tell GTM a checkout is opening (web path). GTM fires the Meta InitiateCheckout.
      pushEvent("initiate_checkout", {
        value:    startTrial ? 1 : 499,
        currency: "INR",
      });

      let result: any;
      try {
        result = await cashfree.subscriptionsCheckout({
          subsSessionId:  params.subscriptionSessionId,
          redirectTarget: isNative ? "_self" : "_modal",
        });
        diag("after subscriptionsCheckout", result);
      } catch (sdkErr: any) {
        diag("subscriptionsCheckout THREW", {
          message: sdkErr?.message ?? String(sdkErr),
          name:    sdkErr?.name,
        });
        throw sdkErr;
      }
      // ── end temporary diagnostic ─────────────────────────────────────────

      if (result?.redirect) {
        // Customer is being sent to return_url. Nothing to do here; keep the
        // spinner up until the browser navigates.
        return;
      }

      if (result?.error) {
        // Covers "customer closed the modal" as well as genuine errors, so
        // never claim the payment failed — check with the server instead.
        console.warn("[subscription] checkout closed or errored:", result.error);
        await confirmSubscription(params.subscriptionId, { voucherCode, startTrial, planKey });
        return;
      }

      // paymentDetails present, or modal completed. Either way the server
      // decides whether it counts.
      await confirmSubscription(params.subscriptionId, { voucherCode, startTrial, planKey });
    } catch (err: any) {
      console.error("[subscription] upgrade failed:", err?.message ?? err);
      toast.error(err?.message ?? "Could not start checkout. Please try again.");
      setPaying(null);
    }
  }

  return (
    <div className="max-w-5xl mx-auto py-8 px-4">
      <div className="mb-8">
        <h1 className="text-3xl font-semibold tracking-tight">Simple, clinician-friendly pricing</h1>
        <p className="text-muted-foreground mt-2 leading-relaxed">
          Choose the plan that works for your practice. Upgrade when it grows.
        </p>
      </div>

      {confirming && (
        <div className="mb-6 rounded-xl border border-primary/30 bg-primary/5 p-4 flex items-center gap-3">
          <Loader2 className="h-4 w-4 animate-spin text-primary shrink-0" />
          <p className="text-sm">
            Confirming your payment with the bank. Please don't close this page.
          </p>
        </div>
      )}

      {/* Current plan banner */}
      {!isLoading && sub && (
        <div className={`mb-6 rounded-xl border p-4 flex items-center justify-between gap-4 flex-wrap ${
          isPaid ? "bg-primary/5 border-primary/30" : "bg-muted/40 border-border"
        }`}>
          <div>
            <p className="font-semibold text-sm">
              {isPaid
                ? `You're on ${(sub?.plans as any)?.display_name ?? sub?.plan}`
                : "You're on the Free (Starter) plan"}
            </p>
            {isPaid && sub?.plan_expires_at && (
              <p className="text-xs text-muted-foreground mt-0.5">
                {isCancelled
                  ? `Cancelled — access until ${formatDate(sub.plan_expires_at)}, then moves to the Free plan. No further charges.`
                  : sub?.status === "trialing"
                  ? `Trial ends ${formatDate(sub.plan_expires_at)} — then ₹499/month auto-charges`
                  : sub?.next_billing_date
                  ? `Next billing date: ${formatDate(sub.next_billing_date)} · ₹499/month`
                  : `Active until ${formatDate(sub.plan_expires_at)}`}
              </p>
            )}
            {!isPaid && (
              <p className="text-xs text-muted-foreground mt-0.5">
                {sub?.generations_used ?? 0} / 10 posts used this month
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            {isPaid && (
              <Badge className={isCancelled ? "bg-muted-foreground/20 text-foreground" : "bg-primary text-primary-foreground"}>
                {isCancelled ? "Cancelling" : sub?.status === "trialing" ? "Trial" : "Active"}
              </Badge>
            )}
            {canCancel && (
              <Button
                variant="outline"
                size="sm"
                className="text-muted-foreground hover:text-destructive"
                onClick={() => setCancelDialogOpen(true)}
              >
                Cancel Subscription
              </Button>
            )}
          </div>
        </div>
      )}

      <Dialog open={cancelDialogOpen} onOpenChange={(open) => !cancelling && setCancelDialogOpen(open)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Cancel your {(sub?.plans as any)?.display_name ?? sub?.plan} subscription?</DialogTitle>
            <DialogDescription className="space-y-2">
              <span className="block">
                {sub?.plan_expires_at
                  ? `You'll keep full access until ${formatDate(sub.plan_expires_at)}${
                      sub?.next_billing_date ? " (your next billing date)" : ""
                    }. After that, you'll move to the Free plan and won't be charged ₹499 again.`
                  : "You'll keep access until the end of your current billing period, then move to the Free plan with no further charges."}
              </span>
              <span className="block">This only stops future billing — it does not cancel access early.</span>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="sm:flex-col sm:justify-stretch sm:space-x-0 gap-2">
            <Button
              variant="destructive"
              onClick={handleCancelSubscription}
              disabled={cancelling}
              className="w-full"
            >
              {cancelling ? <><Loader2 className="h-4 w-4 animate-spin" /> Cancelling...</> : "Cancel Subscription"}
            </Button>
            <Button
              variant="outline"
              onClick={() => setCancelDialogOpen(false)}
              disabled={cancelling}
              className="w-full"
            >
              Keep my subscription
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Voucher input */}
      <div className="mb-8 rounded-xl border bg-card p-4">
        {appliedVoucher ? (
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Tag className="h-4 w-4 text-green-600" />
              <span className="text-sm font-medium text-green-700">
                <span className="font-mono">{appliedVoucher.code}</span> applied —{" "}
                {appliedVoucher.discountPercentage}% off on{" "}
                {appliedVoucher.applicablePlans.join(", ")}
              </span>
            </div>
            <Button variant="ghost" size="sm" onClick={clearVoucher} className="h-7 w-7 p-0">
              <X className="h-4 w-4" />
            </Button>
          </div>
        ) : (
          <div className="flex gap-2">
            <Input
              placeholder="Have a voucher code? Enter here"
              value={voucherInput}
              onChange={(e) => setVoucherInput(e.target.value.toUpperCase())}
              onKeyDown={(e) => e.key === "Enter" && handleApplyVoucher()}
              className="font-mono"
            />
            <Button
              variant="outline"
              onClick={handleApplyVoucher}
              disabled={applyingVoucher || !voucherInput.trim()}
              className="shrink-0"
            >
              {applyingVoucher ? <Loader2 className="h-4 w-4 animate-spin" /> : "Apply"}
            </Button>
          </div>
        )}
      </div>

      {/* Plan cards */}
      <div className="grid md:grid-cols-3 gap-5 items-stretch">
        {PLANS.map((plan) => {
          const Icon      = plan.icon;
          const isCurrent = currentPlanName === plan.key;
          const isPaying  = payingPlan === plan.key;
          const pricing   = getDiscountedPrice(plan);
          const trialEligible =
            plan.key === "growth" && !isCurrent && !isLoading && !sub?.trial_used_at;

          return (
            <div
              key={plan.key}
              className={cn("relative flex flex-col", plan.popular && "z-10")}
            >
              {plan.popular && <GlowHalo inset="-inset-3" className="rounded-[28px]" />}
              {plan.popular && !isCurrent && (
                <Badge className="absolute -top-3 left-6 z-10 border-transparent bg-primary text-primary-foreground shadow-[0_0_16px_-2px_var(--color-primary)]">
                  Most popular
                </Badge>
              )}
              {isCurrent && (
                <Badge className="absolute -top-3 right-6 z-10 border-transparent bg-success/10 text-success">
                  Current plan
                </Badge>
              )}

              <SpotlightCard
                active={plan.popular}
                className={cn(
                  "p-7 transition-transform duration-200 hover:-translate-y-1.5 flex flex-col h-full",
                  plan.popular && "ring-1 ring-primary/40",
                )}
              >
                <div
                  className={cn(
                    "h-10 w-10 rounded-xl grid place-items-center mb-4",
                    plan.popular ? "bg-primary text-primary-foreground" : "bg-primary/10 text-primary",
                  )}
                >
                  <Icon className="h-5 w-5" strokeWidth={1.9} />
                </div>
                <p className="text-sm font-medium text-muted-foreground">{plan.name}</p>

                <div className="flex items-baseline gap-2 mt-2">
                  {plan.free ? (
                    <span className="text-3xl font-semibold tracking-tight">Free</span>
                  ) : pricing.discounted ? (
                    <>
                      <span className="text-3xl font-semibold tracking-tight text-primary">
                        {formatPrice(Math.round(pricing.final))}
                      </span>
                      <span className="text-sm text-muted-foreground line-through">
                        {formatPrice(pricing.original)}
                      </span>
                      <Badge className="border-transparent bg-success/10 text-success text-xs">
                        {appliedVoucher!.discountPercentage}% off
                      </Badge>
                    </>
                  ) : (
                    <>
                      <span className="text-3xl font-semibold tracking-tight">{formatPrice(plan.price)}</span>
                      <span className="text-sm text-muted-foreground">{plan.period}</span>
                    </>
                  )}
                </div>
                {!plan.free && pricing.discounted && (
                  <span className="text-xs text-muted-foreground">{plan.period}</span>
                )}
                {trialEligible && (
                  <p className="text-xs font-medium text-primary mt-1 leading-relaxed">
                    {GROWTH_TRIAL_SUPPORTING_TEXT}
                  </p>
                )}
                <p className="text-sm text-primary mt-1.5 font-medium">{plan.gens}</p>
                <p className="text-sm text-muted-foreground mt-2 leading-relaxed">{plan.description}</p>

                <ul className="space-y-2.5 text-sm mt-6 flex-1">
                  {plan.features.map((f) => (
                    <li key={f} className="flex gap-2.5">
                      <Check className="h-4 w-4 text-primary mt-0.5 shrink-0" />
                      <span className="text-foreground/90">{f}</span>
                    </li>
                  ))}
                </ul>

                {isCurrent || plan.free ? (
                  <Button variant="outline" className="w-full mt-7" disabled>
                    {plan.free && !isCurrent ? "Free Plan" : "Current Plan"}
                  </Button>
                ) : (
                  <Button
                    className={cn(
                      "relative w-full mt-7 gap-2 overflow-hidden transition-transform duration-200",
                      plan.popular &&
                        "shadow-[0_10px_30px_-10px_color-mix(in_oklch,var(--color-primary)_60%,transparent)] hover:shadow-[0_14px_36px_-8px_color-mix(in_oklch,var(--color-primary)_70%,transparent)]",
                    )}
                    variant={plan.popular ? "default" : "outline"}
                    onClick={() => handleUpgrade(plan.key, trialEligible)}
                    disabled={!!payingPlan || isLoading || confirming}
                  >
                    {plan.popular && <ShineSweep />}
                    {isPaying ? (
                      <><Loader2 className="h-4 w-4 animate-spin" /> Processing...</>
                    ) : plan.key === "growth" ? (
                      growthButtonLabel(trialEligible)
                    ) : (
                      `Upgrade to ${plan.name} — ${formatPrice(Math.round(pricing.final))}`
                    )}
                  </Button>
                )}
              </SpotlightCard>
            </div>
          );
        })}
      </div>

      <p className="text-center text-sm text-muted-foreground mt-8">
        All new accounts start on the free Starter plan with 10 posts/month.
        Paid plans activate immediately after payment. The Growth trial is ₹1 for 7 days,
        available once per account — ₹499/month auto-charges automatically when the trial ends.
      </p>
    </div>
  );
}
