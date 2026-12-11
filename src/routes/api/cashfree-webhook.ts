/**
 * src/routes/api/cashfree-webhook.ts
 *
 * Cashfree posts here for every subscription event: mandate authorisation,
 * mandate status changes, and each scheduled renewal charge.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS FILE WAS REWRITTEN
 *
 * The first version used h3's `defineEventHandler` as a default export, copied
 * from the existing payu-webhook.ts. That pattern does NOT register a route in
 * TanStack Start 1.169. The route generator only picks up files that export a
 * `Route` created by `createFileRoute`, so the file compiled cleanly, the build
 * went green, and the endpoint returned 404.
 *
 * Verified the same way for /api/payu-webhook in production: also 404, and
 * neither route appears in routeTree.gen.ts. That webhook has never worked.
 *
 * Correct shape per TanStack Start docs (Server Routes guide):
 *
 *   createFileRoute('/api/path')({ server: { handlers: { POST: fn } } })
 *
 * Handlers receive a standard Web `Request` and return a `Response`.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE ONE THING THAT WILL SILENTLY BREAK THIS
 *
 * The signature is computed over `timestamp + RAW BODY` — the exact bytes
 * Cashfree sent. `request.text()` gives us those bytes. Parsing the JSON and
 * re-serialising it would change whitespace and key order, and the signature
 * would never match. So: read text, verify, then parse.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * REGISTER IN THE CASHFREE DASHBOARD
 *   Developers -> Subscriptions -> Webhooks -> Add Webhook Endpoint
 *   URL:     https://<host>/api/cashfree-webhook
 *   Version: 2026-01-01
 *
 * Subscribe to at least:
 *   SUBSCRIPTION_AUTH_STATUS
 *   SUBSCRIPTION_STATUS_CHANGED
 *   SUBSCRIPTION_PAYMENT_SUCCESS
 *   SUBSCRIPTION_PAYMENT_FAILED
 */

import { createFileRoute } from "@tanstack/react-router";
import {
  handleCashfreeWebhook,
  verifyCashfreeWebhookSignature,
  webhookTimestampIsFresh,
} from "@/lib/api/payment.functions.cashfree";

export const Route = createFileRoute("/api/cashfree-webhook")({
  server: {
    handlers: {
      /**
       * GET exists purely so the endpoint can be proved reachable without
       * sending a signed payload. It touches nothing and returns no data.
       * Useful for confirming the route registered at all — which is the bug
       * that bit us the first time round.
       */
      GET: async () => {
        const isProd = process.env.CASHFREE_ENV === "production";

        // In production, report nothing but liveness. Outside production,
        // report WHETHER each variable is set — never its value — so a
        // missing secret shows up here instead of as a mystery checkout
        // failure. Booleans and lengths only.
        if (isProd) {
          return Response.json({ ok: true, endpoint: "cashfree-webhook" });
        }

        const present = (v?: string) => ({ set: !!v, length: v?.length ?? 0 });

        // NEVER echo an environment variable's raw value, not even one that
        // "should" only ever hold a keyword. An earlier version of this
        // endpoint printed CASHFREE_ENV verbatim, and when a secret key was
        // pasted into that variable by mistake the endpoint served it
        // publicly. Report only which of the two expected values it matches.
        const rawEnv = process.env.CASHFREE_ENV;
        const envStatus =
          rawEnv === "production" ? "production"
          : rawEnv === "sandbox"  ? "sandbox"
          : !rawEnv               ? "unset (defaults to sandbox)"
          : "INVALID — not 'sandbox' or 'production'; defaulting to sandbox";

        return Response.json({
          ok:       true,
          endpoint: "cashfree-webhook",
          env:      envStatus,
          config: {
            CASHFREE_CLIENT_ID:      present(process.env.CASHFREE_CLIENT_ID),
            CASHFREE_CLIENT_SECRET:  present(process.env.CASHFREE_CLIENT_SECRET),
            CASHFREE_WEBHOOK_SECRET: present(process.env.CASHFREE_WEBHOOK_SECRET),
            APP_URL:                 present(process.env.VITE_APP_URL ?? process.env.APP_URL),
          },
        });
      },

      POST: async ({ request }) => {
        // 1. Raw bytes, before anything can touch them.
        const rawBody = await request.text();

        if (!rawBody) {
          console.error("[cashfree-webhook] Empty body.");
          return new Response("empty body", { status: 400 });
        }

        const signature = request.headers.get("x-webhook-signature") ?? "";
        const timestamp = request.headers.get("x-webhook-timestamp") ?? "";

        // 2. Reject anything unsigned or stale BEFORE parsing. This payload
        //    decides paid access, so an unverified one is never processed.
        if (!verifyCashfreeWebhookSignature(rawBody, signature, timestamp)) {
          console.error(
            `[cashfree-webhook][SIGNATURE_REJECTED] timestamp=${timestamp} ` +
            `bodyLength=${rawBody.length}`
          );
          // 401 rather than 200: a signature failure means either a
          // misconfigured secret or a forged request. Both should be loud.
          return new Response("invalid signature", { status: 401 });
        }

        if (!webhookTimestampIsFresh(timestamp)) {
          console.error(`[cashfree-webhook][REPLAY_REJECTED] timestamp=${timestamp}`);
          return new Response("stale timestamp", { status: 401 });
        }

        // 3. Now it is safe to parse.
        let payload: any;
        try {
          payload = JSON.parse(rawBody);
        } catch {
          console.error("[cashfree-webhook] Signature valid but body is not JSON.");
          return new Response("invalid json", { status: 400 });
        }

        const type = String(payload?.type ?? "unknown");

        try {
          const result = await handleCashfreeWebhook(payload);

          console.log(
            `[cashfree-webhook] type=${type} result=${result.handled}` +
            ("reason" in result ? ` reason=${result.reason}` : "")
          );

          // 200 so Cashfree stops retrying. The handler is idempotent, so a
          // retry would be harmless, just noisy.
          return new Response("OK", { status: 200 });
        } catch (e: any) {
          // A genuine server-side failure (database down, for instance).
          // Return 500 so Cashfree retries and the event is not lost.
          console.error(`[cashfree-webhook][HANDLER_ERROR] type=${type}:`, e?.message ?? e);
          return new Response("handler error", { status: 500 });
        }
      },
    },
  },
});
