// src/components/landing/promo-popups.tsx
//
// Two ₹1-offer popups for the landing page:
//   1. On-open popup   — shows ~1.5s after first load
//   2. 30-second popup — shows at 30s dwell IF the on-open one was dismissed
//
// Rules baked in:
//   - Never shows for a logged-in user (best-effort supabase session check).
//   - Shows at most once each per browser session (sessionStorage, try/caught).
//   - Fully dismissable: X button, backdrop click, or Esc.
//   - Mobile-safe: centered card, never covers the whole viewport.
//   - Tracking: pushes `popup_view` / `popup_cta_click` to dataLayer.
//     (The CTA routes to /register, where the existing `sign_up` pixel event fires —
//      so we deliberately do NOT fire a Meta standard event from here.)
//
// Integration (in the landing route, e.g. src/routes/index.tsx):
//   import { PromoPopups } from "@/components/landing/promo-popups";
//   ...then render <PromoPopups /> once, anywhere inside the page.

import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { supabase } from "@/lib/supabase";
import { Sparkles, X } from "lucide-react";

const SEEN_OPEN = "_mp_popup_open_seen";
const SEEN_DWELL = "_mp_popup_dwell_seen";
const OPEN_DELAY_MS = 1500;
const DWELL_DELAY_MS = 30_000;

function ss(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
function ssSet(key: string, val: string) {
  try {
    sessionStorage.setItem(key, val);
  } catch {
    /* private mode / storage disabled — just skip the guard */
  }
}
function track(event: string, params: Record<string, unknown> = {}) {
  try {
    (window as any).dataLayer = (window as any).dataLayer || [];
    (window as any).dataLayer.push({ event, ...params });
  } catch {
    /* tracking must never break the page */
  }
}

type Which = "on_open" | "dwell_30s" | null;

export function PromoPopups() {
  const [active, setActive] = useState<Which>(null);
  const [allowed, setAllowed] = useState(false); // true only once we know user is logged OUT

  // Only run for logged-out visitors.
  useEffect(() => {
    let cancelled = false;
    supabase.auth
      .getSession()
      .then(({ data }) => {
        if (!cancelled && !data.session) setAllowed(true);
      })
      .catch(() => {
        // If the check fails, fail safe: don't show popups.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // On-open popup after a short delay.
  useEffect(() => {
    if (!allowed) return;
    if (ss(SEEN_OPEN)) return;
    const t = setTimeout(() => {
      setActive((cur) => (cur === null ? "on_open" : cur));
    }, OPEN_DELAY_MS);
    return () => clearTimeout(t);
  }, [allowed]);

  // 30-second dwell popup — only if the on-open one was already dismissed.
  useEffect(() => {
    if (!allowed) return;
    if (ss(SEEN_DWELL)) return;
    const t = setTimeout(() => {
      if (!ss(SEEN_OPEN)) return; // on-open hasn't been dealt with yet; don't stack
      setActive((cur) => (cur === null ? "dwell_30s" : cur));
    }, DWELL_DELAY_MS);
    return () => clearTimeout(t);
  }, [allowed]);

  // Fire a view event when a popup becomes visible.
  useEffect(() => {
    if (active) track("popup_view", { popup: active });
  }, [active]);

  // Esc to close.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  function dismiss() {
    if (active === "on_open") ssSet(SEEN_OPEN, "1");
    if (active === "dwell_30s") ssSet(SEEN_DWELL, "1");
    setActive(null);
  }

  function onCta() {
    track("popup_cta_click", { popup: active });
    // Mark both seen so it doesn't pop again this session.
    ssSet(SEEN_OPEN, "1");
    ssSet(SEEN_DWELL, "1");
    setActive(null);
  }

  if (!active) return null;

  const copy =
    active === "on_open"
      ? {
          heading: "Start today for ₹1",
          body: "Create your first branded patient-education post with full access for 7 days. Pay ₹1 now, ₹499/month after. Cancel anytime.",
          cta: "Start for ₹1",
          dismiss: "Maybe later",
        }
      : {
          heading: "Still deciding?",
          body: "See how your clinic's first post looks before you commit. ₹1 gets you full access for a week.",
          cta: "Show me — ₹1",
          dismiss: "No thanks",
        };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={copy.heading}
      onClick={dismiss}
      className="fixed inset-0 z-[100] flex items-end justify-center bg-black/40 p-4 backdrop-blur-sm sm:items-center"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-md rounded-2xl border border-border bg-background p-6 shadow-2xl sm:p-7"
      >
        <button
          type="button"
          onClick={dismiss}
          aria-label="Close"
          className="absolute right-3 top-3 rounded-full p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>

        <h2 className="pr-6 text-xl font-semibold tracking-tight">{copy.heading}</h2>
        <p className="mt-2 text-[15px] leading-relaxed text-muted-foreground">{copy.body}</p>

        <div className="mt-5 flex flex-col gap-2">
          <Button size="lg" asChild className="w-full gap-2" onClick={onCta}>
            <Link to="/register">
              <Sparkles className="h-4 w-4" /> {copy.cta}
            </Link>
          </Button>
          <button
            type="button"
            onClick={dismiss}
            className="text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            {copy.dismiss}
          </button>
        </div>

        <p className="mt-4 text-center text-xs text-muted-foreground">
          7 days full access · ₹499/month after · cancel anytime
        </p>
      </div>
    </div>
  );
}
