// ============================================================================
// Supabase Edge Function: send-lifecycle-emails
//
// Four lifecycle emails, one daily pass:
//
//   first_post    signed up 2-7 days ago, never generated anything
//   comeback      generated before, nothing in the last 7 days
//   trial_ending  trialing, period ends within 2 days  (TRANSACTIONAL)
//   credit_cap    free tier, 8 or 9 of 10 posts used
//
// ─────────────────────────────────────────────────────────────────────────────
// SAFETY
//
//   DRY RUN BY DEFAULT. With LIFECYCLE_EMAILS_LIVE unset or not exactly
//   "true", this sends nothing and only logs who WOULD receive what. Make it
//   live only after reading a dry-run output and agreeing with the list.
//
//   Every send is recorded in public.email_sends BEFORE the Resend call, and
//   the unique index on (user_id, email_type, dedupe_key) is what stops the
//   daily cron re-sending. Recording first means a crash mid-send can at worst
//   skip an email; recording after could spam someone daily forever. For
//   marketing mail, silence is the safer failure.
//
//   Opt-outs are honoured for the three marketing emails. trial_ending is
//   TRANSACTIONAL - it warns someone that ₹499 is about to leave their account
//   - so it ignores the opt-out. That is deliberate, and it is the right side
//   of the line: a surprise debit becomes a chargeback and a bad review.
//
//   A per-run cap (MAX_SENDS_PER_RUN) limits the damage from any query that
//   matches far more people than intended.
//
// ─────────────────────────────────────────────────────────────────────────────
// DATA NOTES (verified against the live schema, 14 Dec)
//
//   profiles.email is populated; subscriptions.email is NULL for newer
//   signups. So recipients come from profiles, never from subscriptions.
//
//   The free tier appears as 'starter', 'free' AND 'trial' in subscriptions.plan
//   - three names for one thing. All three are matched below. Worth
//   consolidating one day, but this function is not the place to do it.
//
// SECRETS
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY
//   LIFECYCLE_FROM            e.g. "Medipost AI <hello@medipostai.com>"
//   LIFECYCLE_EMAILS_LIVE     "true" to actually send
//   APP_URL                   defaults to https://www.medipostai.com
//
// STATUS: NOT SCHEDULED, NOT LIVE.
// ============================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL              = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_API_KEY            = Deno.env.get("RESEND_API_KEY")!;
// .trim() and strip any trailing slash. The APP_URL secret was found on
// 16 Dec with six trailing spaces, which produced links like
// "https://www.medipostai.com%20%20%20%20%20%20/generate" — every button in
// every lifecycle email led to a Google "invalid URL" warning page.
const APP_URL = (Deno.env.get("APP_URL") ?? "https://www.medipostai.com")
  .trim()
  .replace(/\/+$/, "");
// Reuse the sender the welcome email already uses. A second "from" address on
// the same domain builds its own reputation from zero with the mail providers,
// so everything Medipost sends should come from one address unless there is a
// reason not to. LIFECYCLE_FROM exists only as an override.
const FROM = (
  Deno.env.get("LIFECYCLE_FROM") ??
  Deno.env.get("RESEND_FROM_EMAIL") ??
  "Medipost AI <noreply@medipostai.com>"
).trim();
const LIVE                      = Deno.env.get("LIFECYCLE_EMAILS_LIVE") === "true";

const SUPPORT_EMAIL     = "medipost.ai.26@gmail.com";
const MAX_SENDS_PER_RUN = 200;

/** The free tier goes by three different names in subscriptions.plan. */
const FREE_PLANS = ["starter", "free", "trial"];

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

type EmailType = "first_post" | "comeback" | "trial_ending" | "credit_cap";

interface Candidate {
  userId:     string;
  email:      string;
  firstName:  string;
  type:       EmailType;
  dedupeKey:  string;
  subject:    string;
  bodyHtml:   string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Presentation helpers
// ─────────────────────────────────────────────────────────────────────────────

/** "Dr Anand" where we have a name, "there" where we don't. Never "Dr null". */
function greetingName(fullName: string | null, email: string): string {
  const first = (fullName ?? "").trim().split(/\s+/)[0];
  if (first) return `Dr ${first}`;
  const handle = email.split("@")[0]?.replace(/[._-]+/g, " ").trim();
  return handle ? `Dr ${handle.split(" ")[0]}` : "there";
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-IN", {
    day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata",
  });
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!)
  );
}

/**
 * Shared shell. Plain and narrow - these are read on phones between patients.
 * `showUnsubscribe` is false only for transactional mail.
 */
function layout(opts: {
  bodyHtml: string;
  ctaLabel: string;
  ctaPath: string;
  showUnsubscribe: boolean;
  userId: string;
}): string {
  // TODO: replace with ${APP_URL}/unsubscribe?u=... once that page exists and
  // sets profiles.lifecycle_emails_opted_out_at. Until then this is a mailto,
  // because a link to a page that 404s is worse than no link: the reader
  // concludes there is no way out and presses "spam" instead, which damages
  // delivery of the billing emails that genuinely matter.
  //
  // Styled with an underline and a darker colour on purpose. In the first test
  // send it rendered the same grey as the surrounding text and did not read as
  // clickable at all.
  const unsubscribeHref =
    `mailto:${SUPPORT_EMAIL}` +
    `?subject=${encodeURIComponent("Unsubscribe from tips and reminders")}` +
    `&body=${encodeURIComponent(
      `Please stop sending me tips and reminders.\n\nAccount reference: ${opts.userId}\n`
    )}`;

  const unsubscribe = opts.showUnsubscribe
    ? `<p style="margin:28px 0 0;font-size:12px;color:#8a8f98;line-height:1.6">
         You're getting this because you have a Medipost AI account.
         <a href="${unsubscribeHref}"
            style="color:#5b6168;text-decoration:underline">Unsubscribe from tips and reminders</a>.
         This won't affect billing or account emails.
       </p>`
    : "";

  return `<!doctype html>
<html><body style="margin:0;padding:0;background:#f5f7f8">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f7f8;padding:28px 12px">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
             style="max-width:520px;background:#ffffff;border-radius:14px;padding:32px 28px;
                    font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;
                    color:#16191d;font-size:15px;line-height:1.65">
        <tr><td>
          <div style="font-weight:700;font-size:17px;color:#007594;margin-bottom:22px">Medipost AI</div>
          ${opts.bodyHtml}
          <div style="margin:26px 0 4px">
            <a href="${APP_URL}${opts.ctaPath}"
               style="display:inline-block;background:#007594;color:#ffffff;text-decoration:none;
                      padding:12px 22px;border-radius:9px;font-weight:600;font-size:15px">
              ${esc(opts.ctaLabel)}
            </a>
          </div>
          <p style="margin:26px 0 0;font-size:13px;color:#5b6168;line-height:1.6">
            Reply to this email if you need anything — a person reads every message,
            or write to <a href="mailto:${SUPPORT_EMAIL}" style="color:#007594">${SUPPORT_EMAIL}</a>.
          </p>
          ${unsubscribe}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Candidate queries
// ─────────────────────────────────────────────────────────────────────────────

/** Users who already have a row for this type+key, so we can skip them. */
async function alreadySent(type: EmailType, keys: Map<string, string>): Promise<Set<string>> {
  if (!keys.size) return new Set();
  const { data } = await supabase
    .from("email_sends")
    .select("user_id, dedupe_key")
    .eq("email_type", type)
    .in("user_id", [...keys.keys()]);

  const seen = new Set<string>();
  for (const row of data ?? []) {
    if (keys.get(row.user_id) === row.dedupe_key) seen.add(row.user_id);
  }
  return seen;
}

/** 1. Signed up 2-7 days ago, never generated anything. */
async function firstPost(): Promise<Candidate[]> {
  const from = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const to   = new Date(Date.now() - 2 * 86_400_000).toISOString();

  const { data: people } = await supabase
    .from("profiles")
    .select("id, email, full_name")
    .gte("created_at", from)
    .lte("created_at", to)
    .not("email", "is", null)
    .is("lifecycle_emails_opted_out_at", null);

  if (!people?.length) return [];

  // Exclude anyone who has ever generated.
  const { data: active } = await supabase
    .from("content_generations")
    .select("user_id")
    .in("user_id", people.map((p) => p.id));

  const hasGenerated = new Set((active ?? []).map((g) => g.user_id));
  const fresh = people.filter((p) => !hasGenerated.has(p.id));

  const keys = new Map(fresh.map((p) => [p.id, "once"]));
  const sent = await alreadySent("first_post", keys);

  return fresh.filter((p) => !sent.has(p.id)).map((p) => {
    const name = greetingName(p.full_name, p.email);
    return {
      userId: p.id, email: p.email, firstName: name,
      type: "first_post" as const, dedupeKey: "once",
      subject: "Your first post takes about a minute",
      bodyHtml: layout({
        userId: p.id, ctaLabel: "Create your first post", ctaPath: "/generate",
        showUnsubscribe: true,
        bodyHtml: `
          <p style="margin:0 0 14px">Hello ${esc(name)},</p>
          <p style="margin:0 0 14px">You signed up for Medipost a couple of days ago but haven't made a post yet.</p>
          <p style="margin:0 0 14px">It needs one line from you. Type a topic — "why gums bleed", "monsoon fever",
             anything you'd tell a patient — and Medipost writes the caption, the hashtags and the image,
             in your clinic's branding.</p>
          <p style="margin:0">If something got in the way, just reply and tell us.</p>`,
      }),
    };
  });
}

/**
 * 2. Last generated between 7 and 30 days ago. At most one per 30 days.
 *
 * WHY THE UPPER BOUND OF 30 DAYS
 *   Without it, "no posts in the last 7 days" matched 36 of 66 users on
 *   14 Dec — but only 1 of those was recently dormant. The other 35 had last
 *   generated over a month earlier. Mailing them from a daily cron is a cold
 *   win-back blast dressed up as a lifecycle nudge: wrong message, wrong
 *   moment, and a fast route to spam complaints that would damage delivery of
 *   the billing emails that actually matter.
 *
 *   Anyone dormant longer than 30 days needs a deliberate, differently worded
 *   campaign with sign-off — not a cron job deciding on its own.
 */
const COMEBACK_MIN_DAYS = 7;
const COMEBACK_MAX_DAYS = 30;

async function comeback(): Promise<Candidate[]> {
  const { data: everGenerated } = await supabase
    .from("content_generations")
    .select("user_id, created_at")
    .order("created_at", { ascending: false });

  const lastSeen = new Map<string, string>();
  for (const g of everGenerated ?? []) {
    if (!lastSeen.has(g.user_id)) lastSeen.set(g.user_id, g.created_at);
  }

  const now    = Date.now();
  const minAgo = now - COMEBACK_MIN_DAYS * 86_400_000;
  const maxAgo = now - COMEBACK_MAX_DAYS * 86_400_000;

  const dormant = [...lastSeen.entries()]
    .filter(([, at]) => {
      const t = new Date(at).getTime();
      return t <= minAgo && t >= maxAgo;
    })
    .map(([id]) => id);

  if (!dormant.length) return [];

  const { data: people } = await supabase
    .from("profiles")
    .select("id, email, full_name")
    .in("id", dormant)
    .not("email", "is", null)
    .is("lifecycle_emails_opted_out_at", null);

  if (!people?.length) return [];

  // At most one comeback email per 30 days, regardless of dedupe key.
  const { data: recentSends } = await supabase
    .from("email_sends")
    .select("user_id")
    .eq("email_type", "comeback")
    .gte("sent_at", new Date(Date.now() - 30 * 86_400_000).toISOString())
    .in("user_id", people.map((p) => p.id));
  const nudgedLately = new Set((recentSends ?? []).map((r) => r.user_id));

  const today = new Date().toISOString().slice(0, 10);

  return people.filter((p) => !nudgedLately.has(p.id)).map((p) => {
    const name = greetingName(p.full_name, p.email);
    return {
      userId: p.id, email: p.email, firstName: name,
      type: "comeback" as const, dedupeKey: today,
      subject: "A topic for this week",
      bodyHtml: layout({
        userId: p.id, ctaLabel: "Open Medipost", ctaPath: "/generate",
        showUnsubscribe: true,
        bodyHtml: `
          <p style="margin:0 0 14px">Hello ${esc(name)},</p>
          <p style="margin:0 0 14px">It's been a week since your last post. Patients scroll every day —
             a clinic that shows up regularly stays in mind when they need you.</p>
          <p style="margin:0">Something you could post today: one myth patients believe about your
             specialty, and the correction. It takes a minute.</p>`,
      }),
    };
  });
}

/** 3. Trial ends within 2 days. TRANSACTIONAL - ignores opt-out. */
async function trialEnding(): Promise<Candidate[]> {
  const now = new Date().toISOString();
  const in2 = new Date(Date.now() + 2 * 86_400_000).toISOString();

  const { data: subs } = await supabase
    .from("subscriptions")
    .select("user_id, plan_expires_at, generations_used, auto_renew")
    .eq("status", "trialing")
    .gte("plan_expires_at", now)
    .lte("plan_expires_at", in2);

  if (!subs?.length) return [];

  const { data: people } = await supabase
    .from("profiles")
    .select("id, email, full_name")
    .in("id", subs.map((s) => s.user_id))
    .not("email", "is", null);

  const byId = new Map((people ?? []).map((p) => [p.id, p]));

  const keys = new Map(
    subs.filter((s) => byId.has(s.user_id))
        .map((s) => [s.user_id, String(s.plan_expires_at).slice(0, 10)])
  );
  const sent = await alreadySent("trial_ending", keys);

  return subs.flatMap((s) => {
    const p = byId.get(s.user_id);
    if (!p || sent.has(s.user_id)) return [];

    const key   = String(s.plan_expires_at).slice(0, 10);
    const when  = formatDate(s.plan_expires_at);
    const name  = greetingName(p.full_name, p.email);
    const made  = Number(s.generations_used ?? 0);

    // Someone who already cancelled must not be told they're about to be charged.
    const charging = s.auto_renew === true;

    return [{
      userId: p.id, email: p.email, firstName: name,
      type: "trial_ending" as const, dedupeKey: key,
      subject: `Your Medipost trial ends on ${when}`,
      bodyHtml: layout({
        userId: p.id, ctaLabel: "Manage subscription", ctaPath: "/subscription",
        showUnsubscribe: false,
        bodyHtml: `
          <p style="margin:0 0 14px">Hello ${esc(name)},</p>
          <p style="margin:0 0 14px">Your ₹1 Growth trial ends on <strong>${esc(when)}</strong>.${
            charging
              ? ` On that day, ₹499 will be charged automatically for the next month,
                  and you'll keep everything you have now — 60 posts a month, Template Studio,
                  all tones and languages, and no watermark.`
              : ` Auto-renewal is already cancelled, so you won't be charged. You'll keep
                  access until that date, then move to the free Starter plan.`
          }</p>
          ${made > 0
            ? `<p style="margin:0 0 14px">You made <strong>${made} ${made === 1 ? "post" : "posts"}</strong> during your trial.</p>`
            : `<p style="margin:0 0 14px">You haven't made a post yet — there's still time to try it.</p>`}
          ${charging
            ? `<p style="margin:0">If Growth isn't right for you, cancel before ${esc(when)} from the
                 Subscription page. You'll keep access until the trial ends and won't be charged.</p>`
            : ""}`,
      }),
    }];
  });
}

/** 4. Free tier, 8 or 9 of 10 used. Once per billing period. */
async function creditCap(): Promise<Candidate[]> {
  const { data: subs } = await supabase
    .from("subscriptions")
    .select("user_id, generations_used, current_period_end")
    .in("plan", FREE_PLANS)
    .gte("generations_used", 8)
    .lte("generations_used", 9);

  if (!subs?.length) return [];

  const { data: people } = await supabase
    .from("profiles")
    .select("id, email, full_name")
    .in("id", subs.map((s) => s.user_id))
    .not("email", "is", null)
    .is("lifecycle_emails_opted_out_at", null);

  const byId = new Map((people ?? []).map((p) => [p.id, p]));

  const keyFor = (s: any) =>
    s.current_period_end ? String(s.current_period_end).slice(0, 10) : "no-period";

  const keys = new Map(
    subs.filter((s) => byId.has(s.user_id)).map((s) => [s.user_id, keyFor(s)])
  );
  const sent = await alreadySent("credit_cap", keys);

  return subs.flatMap((s) => {
    const p = byId.get(s.user_id);
    if (!p || sent.has(s.user_id)) return [];

    const used = Number(s.generations_used ?? 0);
    const left = Math.max(0, 10 - used);
    const name = greetingName(p.full_name, p.email);

    return [{
      userId: p.id, email: p.email, firstName: name,
      type: "credit_cap" as const, dedupeKey: keyFor(s),
      subject: `You have ${left} ${left === 1 ? "post" : "posts"} left this month`,
      bodyHtml: layout({
        userId: p.id, ctaLabel: "See Growth", ctaPath: "/subscription",
        showUnsubscribe: true,
        bodyHtml: `
          <p style="margin:0 0 14px">Hello ${esc(name)},</p>
          <p style="margin:0 0 14px">You've used ${used} of your 10 posts for this month —
             you're one of the more active clinics on Medipost.</p>
          <p style="margin:0">Growth gives you 60 posts a month, Template Studio, every tone and
             audience, and removes the Medipost watermark. ₹499/month, and there's a ₹1 trial
             for 7 days if you haven't used it.</p>`,
      }),
    }];
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Sending
// ─────────────────────────────────────────────────────────────────────────────

/**
 * When set, every email is redirected to this address instead of the real
 * recipient, with the intended recipient shown in the subject.
 *
 * This exists because a dry run proves the targeting is right but says nothing
 * about whether the email itself renders — layout, greeting, button links. Use
 * it to send yourself one of each before any customer sees them.
 */
const TEST_RECIPIENT = Deno.env.get("LIFECYCLE_TEST_RECIPIENT")?.trim() || null;

async function send(c: Candidate): Promise<{ ok: boolean; id?: string; error?: string }> {
  const to      = TEST_RECIPIENT ?? c.email;
  const subject = TEST_RECIPIENT ? `[TEST -> ${c.email}] ${c.subject}` : c.subject;

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${RESEND_API_KEY}`,
        "Content-Type":  "application/json",
      },
      body: JSON.stringify({
        from:     FROM,
        to:       [to],
        subject,
        html:     c.bodyHtml,
        reply_to: SUPPORT_EMAIL,
      }),
    });

    const text = await res.text();
    if (!res.ok) return { ok: false, error: `${res.status} ${text.slice(0, 200)}` };

    let id: string | undefined;
    try { id = JSON.parse(text)?.id; } catch { /* non-JSON success body */ }
    return { ok: true, id };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "network error" };
  }
}

Deno.serve(async (_req) => {
  try {
    const groups = await Promise.all([firstPost(), comeback(), trialEnding(), creditCap()]);
    const all    = groups.flat();

    const summary: Record<string, number> = {
      first_post: 0, comeback: 0, trial_ending: 0, credit_cap: 0,
    };
    for (const c of all) summary[c.type]++;

    // ── Dry run ────────────────────────────────────────────────────────────
    if (!LIVE) {
      for (const c of all) {
        console.log(`[lifecycle][DRY RUN] ${c.type} -> ${c.email} | "${c.subject}"`);
      }
      console.log(
        `[lifecycle][DRY RUN] Would send ${all.length}: ` +
        Object.entries(summary).map(([k, v]) => `${k}=${v}`).join(" ") +
        `. Set LIFECYCLE_EMAILS_LIVE=true to send for real.`
      );
      return new Response(
        JSON.stringify({ dryRun: true, wouldSend: all.length, summary }),
        { headers: { "Content-Type": "application/json" } },
      );
    }

    // ── Live ───────────────────────────────────────────────────────────────
    if (all.length > MAX_SENDS_PER_RUN) {
      console.error(
        `[lifecycle][ABORT] ${all.length} candidates exceeds the ${MAX_SENDS_PER_RUN} cap. ` +
        `Sending nothing. A query is matching far more people than intended — check before releasing.`
      );
      return new Response(
        JSON.stringify({ aborted: "over_cap", candidates: all.length, summary }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    let sent = 0, skipped = 0, failed = 0;

    for (const c of all) {
      // Claim BEFORE sending. The unique index makes this the duplicate guard:
      // if another run already claimed it, insert fails and we skip. Claiming
      // after sending would risk mailing the same person every single day.
      const { error: claimErr } = await supabase.from("email_sends").insert({
        user_id: c.userId, email_type: c.type, dedupe_key: c.dedupeKey,
      });

      if (claimErr) { skipped++; continue; }

      const result = await send(c);

      if (result.ok) {
        sent++;
        if (result.id) {
          await supabase.from("email_sends")
            .update({ resend_id: result.id })
            .eq("user_id", c.userId)
            .eq("email_type", c.type)
            .eq("dedupe_key", c.dedupeKey);
        }
        console.log(
          TEST_RECIPIENT
            ? `[lifecycle][TEST] ${c.type} intended for ${c.email}, redirected to ${TEST_RECIPIENT}`
            : `[lifecycle] sent ${c.type} -> ${c.email}`
        );
      } else {
        failed++;
        // Release the claim so a later run can retry a transient failure.
        await supabase.from("email_sends").delete()
          .eq("user_id", c.userId)
          .eq("email_type", c.type)
          .eq("dedupe_key", c.dedupeKey);
        console.error(`[lifecycle][FAILED] ${c.type} -> ${c.email}: ${result.error}`);
      }
    }

    console.log(
      `[lifecycle] Done. Sent ${sent}, skipped ${skipped}, failed ${failed}. ` +
      Object.entries(summary).map(([k, v]) => `${k}=${v}`).join(" ")
    );

    return new Response(
      JSON.stringify({ dryRun: false, sent, skipped, failed, summary }),
      { headers: { "Content-Type": "application/json" } },
    );
  } catch (e: any) {
    console.error("[lifecycle] Error:", e?.message ?? e);
    return new Response(
      JSON.stringify({ success: false, error: e?.message ?? "unknown" }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }
});
