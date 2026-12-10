/**
 * src/routes/api/cashfree-webhook.ts
 *
 * Replaces src/routes/api/payu-webhook.ts
 *
 * Cashfree posts here for every subscription event: mandate authorisation,
 * mandate status changes, and each scheduled renewal charge.
 *
 * This is the server-side source of truth for activation. It exists for the
 * same reason the PayU one did — a customer who pays in their UPI app and
 * never returns to the browser must still get what they paid for.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE ONE THING THAT WILL SILENTLY BREAK THIS
 *
 * The signature is computed over `timestamp + RAW BODY`. The raw body means
 * the exact bytes Cashfree sent. If anything parses the JSON and re-serialises
 * it before we hash — different whitespace, different key order — the
 * signature will never match and every webhook will be rejected with a 401
 * that looks like a wrong secret.
 *
 * So: readRawBody FIRST, verify, and only then JSON.parse.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * REGISTER IN THE CASHFREE DASHBOARD
 *   Developers → Subscriptions → Webhooks → Add Webhook Endpoint
 *   URL:     https://www.medipostai.com/api/cashfree-webhook
 *   Version: 2026-01-01
 *
 * Registering the endpoint is what generates the webhook secret. Copy it into
 * CASHFREE_WEBHOOK_SECRET in Vercel. Do this in the Test environment first.
 *
 * Subscribe to at least:
 *   SUBSCRIPTION_AUTH_STATUS
 *   SUBSCRIPTION_STATUS_CHANGED
 *   SUBSCRIPTION_PAYMENT_SUCCESS
 *   SUBSCRIPTION_PAYMENT_FAILED
 */

import { defineEventHandler, readRawBody, getRequestHeaders, setResponseStatus } from "h3";
import {
  handleCashfreeWebhook,
  verifyCashfreeWebhookSignature,
  webhookTimestampIsFresh,
} from "@/lib/api/payment.functions.cashfree";

export default defineEventHandler(async (event) => {
  // 1. Raw bytes, before anything can touch them.
  const rawBody = (await readRawBody(event, "utf8")) ?? "";

  if (!rawBody) {
    console.error("[cashfree-webhook] Empty body.");
    setResponseStatus(event, 400);
    return "empty body";
  }

  const headers   = getRequestHeaders(event);
  const signature = String(headers["x-webhook-signature"] ?? "");
  const timestamp = String(headers["x-webhook-timestamp"] ?? "");

  // 2. Reject anything unsigned or stale BEFORE parsing. This payload decides
  //    paid access, so an unverified one is never processed.
  if (!verifyCashfreeWebhookSignature(rawBody, signature, timestamp)) {
    console.error(
      `[cashfree-webhook][SIGNATURE_REJECTED] timestamp=${timestamp} ` +
      `bodyLength=${rawBody.length}`
    );
    // 401 rather than 200: a signature failure means either a misconfigured
    // secret or a forged request, and both should be loud.
    setResponseStatus(event, 401);
    return "invalid signature";
  }

  if (!webhookTimestampIsFresh(timestamp)) {
    console.error(`[cashfree-webhook][REPLAY_REJECTED] timestamp=${timestamp}`);
    setResponseStatus(event, 401);
    return "stale timestamp";
  }

  // 3. Now it is safe to parse.
  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    console.error("[cashfree-webhook] Signature valid but body is not JSON.");
    setResponseStatus(event, 400);
    return "invalid json";
  }

  const type = String(payload?.type ?? "unknown");

  try {
    const result = await handleCashfreeWebhook(payload);

    console.log(
      `[cashfree-webhook] type=${type} result=${result.handled}` +
      ("reason" in result ? ` reason=${result.reason}` : "")
    );

    // 200 so Cashfree stops retrying. The handler is idempotent, so a retry
    // would be harmless, just noisy.
    return "OK";
  } catch (e: any) {
    // A genuine server-side failure (database down, for instance). Return 500
    // so Cashfree retries and the event is not lost.
    console.error(`[cashfree-webhook][HANDLER_ERROR] type=${type}:`, e?.message ?? e);
    setResponseStatus(event, 500);
    return "handler error";
  }
});
