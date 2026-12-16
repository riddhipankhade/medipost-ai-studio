/**
 * src/routes/pay.tsx
 *
 * Checkout bridge for the mobile apps.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS
 *
 * Cashfree's JS SDK cannot run inside a Capacitor WebView. Observed on a real
 * Android device, 16 Dec, production:
 *
 *   - Capacitor correctly reports platform "android"
 *   - The SDK loads (window.Cashfree is present)
 *   - The subscription is created server-side and a valid 172-character
 *     session ID comes back
 *   - subscriptionsCheckout() then returns { redirect: true }
 *
 * Per Cashfree's own documentation, `redirect: true` means the SDK has decided
 * it cannot open checkout in the current window — "an exceptional case only
 * when the page is opened inside an inAppBrowser" — and is handing off to the
 * system browser instead.
 *
 * That handoff is where it breaks. Chrome opens as a separate browser with
 * none of the state the WebView had, so Cashfree's checkout page reports
 * "subs_session_id is not present or is invalid". The session is fine; it
 * simply never travelled.
 *
 * The fix is to stop fighting the handoff and move the WHOLE checkout into the
 * real browser. The native app opens this page externally with the session ID
 * in the query string, and the SDK runs here, in one consistent browser
 * context — the same context that works on desktop.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS PAGE NEEDS NO LOGIN
 *
 * The system browser does not share the app's auth session, so requiring a
 * login here would mean asking the customer to sign in a second time, mid
 * payment. It isn't needed: the subscription has already been created by an
 * authenticated server function, against the signed-in user, and the session
 * ID is a short-lived single-use token that only opens that one checkout.
 * It grants no access to the account.
 *
 * Activation happens server-side from the Cashfree webhook, not from anything
 * this page does — so a customer who pays and closes the browser still gets
 * what they paid for.
 */

import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Loader2, AlertCircle, CheckCircle2 } from "lucide-react";

export const Route = createFileRoute("/pay")({
  head: () => ({ meta: [{ title: "Complete your payment — Medipost AI" }] }),
  component: PayBridge,
});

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

const SDK_URL = "https://sdk.cashfree.com/js/v3/cashfree.js";

function loadSdk(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (window.Cashfree) { resolve(); return; }
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${SDK_URL}"]`);
    if (existing) {
      existing.addEventListener("load", () => resolve());
      existing.addEventListener("error", () => reject(new Error("sdk load failed")));
      return;
    }
    const s = document.createElement("script");
    s.src = SDK_URL;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("sdk load failed"));
    document.body.appendChild(s);
  });
}

type State =
  | { kind: "starting" }
  | { kind: "done" }
  | { kind: "error"; message: string };

function PayBridge() {
  const [state, setState] = useState<State>({ kind: "starting" });

  // React runs effects twice in development. Checkout must only open once.
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    const params  = new URLSearchParams(window.location.search);
    const session = params.get("s");
    const mode    = params.get("mode") === "sandbox" ? "sandbox" : "production";

    if (!session) {
      setState({ kind: "error", message: "This payment link is incomplete. Please start again from the app." });
      return;
    }

    (async () => {
      try {
        await loadSdk();
        if (!window.Cashfree) throw new Error("sdk unavailable");

        const cashfree = window.Cashfree({ mode });

        // _self: a full navigation in a real browser. This is the path that
        // works on desktop. We are no longer inside a WebView, so the SDK has
        // no reason to fall back to its broken redirect handling.
        const result = await cashfree.subscriptionsCheckout({
          subsSessionId:  session,
          redirectTarget: "_self",
        });

        if (result?.error) {
          setState({
            kind: "error",
            message: "We couldn't open the payment page. Please go back to the app and try again.",
          });
          return;
        }

        // Normally the browser has already navigated away by now.
        setState({ kind: "done" });
      } catch {
        setState({
          kind: "error",
          message: "We couldn't open the payment page. Please go back to the app and try again.",
        });
      }
    })();
  }, []);

  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-5">
      <div className="w-full max-w-sm text-center">
        <div className="text-[17px] font-bold text-primary mb-8">Medipost AI</div>

        {state.kind === "starting" && (
          <>
            <Loader2 className="h-7 w-7 animate-spin text-primary mx-auto" />
            <p className="mt-5 text-[15px] font-medium">Opening secure payment…</p>
            <p className="mt-2 text-sm text-muted-foreground leading-relaxed">
              You'll be taken to Cashfree to approve the mandate. This only takes a moment.
            </p>
          </>
        )}

        {state.kind === "done" && (
          <>
            <CheckCircle2 className="h-7 w-7 text-primary mx-auto" />
            <p className="mt-5 text-[15px] font-medium">Payment page opened</p>
            <p className="mt-2 text-sm text-muted-foreground leading-relaxed">
              Once you've finished, return to the Medipost app. Your plan will be
              active — pull down to refresh if it hasn't updated yet.
            </p>
          </>
        )}

        {state.kind === "error" && (
          <>
            <AlertCircle className="h-7 w-7 text-destructive mx-auto" />
            <p className="mt-5 text-[15px] font-medium">Something went wrong</p>
            <p className="mt-2 text-sm text-muted-foreground leading-relaxed">{state.message}</p>
            <p className="mt-5 text-xs text-muted-foreground">
              Need help? Write to medipost.ai.26@gmail.com
            </p>
          </>
        )}
      </div>
    </div>
  );
}
