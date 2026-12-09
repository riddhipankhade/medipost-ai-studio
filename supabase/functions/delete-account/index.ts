// supabase/functions/delete-account/index.ts
//
// Permanently deletes the signed-in customer's account.
//
// Required by App Store guideline 5.1.1(v): an app that lets people create an
// account must let them delete it from inside the app. Deactivation is not
// enough, and sending them to email support is only acceptable for
// highly-regulated industries, which this is not.
//
// WHOSE ACCOUNT GETS DELETED
//   The user id comes from the verified JWT and from nowhere else. The request
//   body is never trusted for identity. There is deliberately no way to pass a
//   user id in — if there were, one customer could delete another.
//
// ORDER OF OPERATIONS
//   1. public.delete_user_data()  — the tables with no cascade: brand kits,
//      generated content, subscriptions, favourites; scrubs support tickets.
//   2. auth.admin.deleteUser()    — the auth row, which cascades profiles and
//      support conversations.
//
//   Data first, auth last, on purpose. If step 2 fails the customer still has
//   a login and can retry, and we have a loud log. The reverse order would
//   leave orphaned data with no account to trigger a retry from.
//
// Deploy WITH JWT verification (no --no-verify-jwt):
//   supabase functions deploy delete-account

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY     = Deno.env.get("SUPABASE_ANON_KEY")!;

const admin = createClient(SUPABASE_URL, SERVICE_KEY);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let userId: string | null = null;

  try {
    // ── Who is asking ────────────────────────────────────────────
    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader.startsWith("Bearer ")) return json({ error: "Not signed in" }, 401);

    const asUser = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user }, error: authErr } = await asUser.auth.getUser();
    if (authErr || !user) return json({ error: "Not signed in" }, 401);

    userId = user.id;

    // ── Explicit confirmation ────────────────────────────────────
    // The UI already asks the customer to type DELETE. Requiring it here too
    // means a stray POST — a retried request, a misfired fetch — cannot wipe
    // an account on its own.
    const body = await req.json().catch(() => null);
    if (body?.confirm !== "DELETE") {
      return json({ error: "Confirmation missing." }, 400);
    }

    console.log(`[delete-account] starting for user=${userId}`);

    // ── 1. Everything that does not cascade ──────────────────────
    const { data: removed, error: dataErr } = await admin.rpc("delete_user_data", {
      p_user_id: userId,
    });

    if (dataErr) {
      console.error(`[delete-account] delete_user_data failed for ${userId}:`, dataErr.message);
      // Nothing has been destroyed at this point — the function is one
      // transaction. Safe to tell the customer to try again.
      return json({
        error: "We couldn't complete the deletion just now. Please try again, " +
               "or email medipost.ai.26@gmail.com and we'll do it for you.",
      }, 500);
    }

    console.log(`[delete-account] data removed for ${userId}:`, JSON.stringify(removed));

    // ── 2. The auth user, which cascades the rest ────────────────
    const { error: authDelErr } = await admin.auth.admin.deleteUser(userId);

    if (authDelErr) {
      // Their content is gone but the login survives. Say so honestly rather
      // than reporting success — and shout in the logs, because this needs a
      // human to finish the job.
      console.error(
        `[delete-account] DATA DELETED BUT AUTH USER REMAINS for ${userId}: ${authDelErr.message}`,
      );
      return json({
        error: "Your content has been deleted, but we couldn't remove the login itself. " +
               "Please email medipost.ai.26@gmail.com and we'll finish it — nothing of " +
               "yours remains in the app.",
      }, 500);
    }

    console.log(`[delete-account] completed for user=${userId}`);
    return json({ ok: true, removed });
  } catch (e: any) {
    console.error(`[delete-account] fatal for ${userId ?? "unknown"}:`, e?.message ?? e);
    return json({
      error: "Something went wrong at our end. Please try again, or email " +
             "medipost.ai.26@gmail.com.",
    }, 500);
  }
});
