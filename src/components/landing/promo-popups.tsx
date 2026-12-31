// src/components/landing/promo-popups.tsx
//
// In-app ₹1-trial nudge for signed-in users who haven't started the trial yet.
//
// Behaviour (all handled here; eligibility is decided by the parent via `enabled`):
//   - Shows only when `enabled` is true — AppShell passes
//     `!isPro && useGrowthTrialEligible(userId)`, so it never shows to a paying
//     user or to anyone who has already taken the trial.
//   - Fires ~60 seconds after the user is in the app.
//   - At most once per calendar day (localStorage date stamp, survives reloads
//     and new sessions; resets the next day).
//   - Dismissable: X, backdrop click, or Esc. CTA routes to /subscription.
//
// Mount once in AppShell:
//   const trialEligible = useGrowthTrialEligible(user?.id);
//   const canStartTrial = !isPro && trialEligible;
//   ...
//   <PromoPopups enabled={canStartTrial} />

import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { Sparkles, X } from "lucide-react";

const LAST_SHOWN_KEY = "_mp_trial_nudge_last"; // stores "YYYY-MM-DD"
const DELAY_MS = 60_000; // one minute after entering the app

function today(): string {
  return new Date().toISOString().slice(0, 10);
}
function getLastShown(): string | null {
  try {
    return localStorage.getItem(LAST_SHOWN_KEY);
  } catch {
    return null;
  }
}
function markShownToday() {
  try {
    localStorage.setItem(LAST_SHOWN_KEY, today());
  } catch {
    /* storage blocked — the popup simply won't be day-capped */
  }
}
function track(event: string) {
  try {
    (window as any).dataLayer = (window as any).dataLayer || [];
    (window as any).dataLayer.push({ event });
  } catch {
    /* tracking must never break the app */
  }
}

export function PromoPopups({ enabled = false }: { enabled?: boolean }) {
  const [open, setOpen] = useState(false);

  // Start the 60s timer once the user is confirmed eligible.
  useEffect(() => {
    if (!enabled) return;
    if (getLastShown() === today()) return; // already nudged today
    const t = setTimeout(() => {
      if (getLastShown() === today()) return; // re-check at fire time
      markShownToday();
      setOpen(true);
    }, DELAY_MS);
    return () => clearTimeout(t);
  }, [enabled]);

  // View tracking + Esc-to-close while open.
  useEffect(() => {
    if (!open) return;
    track("trial_nudge_view");
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Start your ₹1 trial"
      onClick={() => setOpen(false)}
      className="fixed inset-0 z-[100] flex items-end justify-center bg-black/40 p-4 backdrop-blur-sm sm:items-center"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-md rounded-2xl border border-border bg-background p-6 shadow-2xl sm:p-7"
      >
        <button
          type="button"
          onClick={() => setOpen(false)}
          aria-label="Close"
          className="absolute right-3 top-3 rounded-full p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>

        <h2 className="pr-6 text-xl font-semibold tracking-tight">Unlock everything for ₹1</h2>
        <p className="mt-2 text-[15px] leading-relaxed text-muted-foreground">
          Start your 7-day Growth trial for just ₹1 — all templates, unlimited posts, and no
          watermark. ₹499/month after, cancel anytime before it renews.
        </p>

        <div className="mt-5 flex flex-col gap-2">
          <Button
            size="lg"
            asChild
            className="w-full gap-2"
            onClick={() => {
              track("trial_nudge_cta");
              setOpen(false);
            }}
          >
            <Link to="/subscription">
              <Sparkles className="h-4 w-4" /> Start for ₹1
            </Link>
          </Button>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            Maybe later
          </button>
        </div>

        <p className="mt-4 text-center text-xs text-muted-foreground">
          7 days full access · ₹499/month after · cancel anytime
        </p>
      </div>
    </div>
  );
}
