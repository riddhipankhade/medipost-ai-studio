-- ============================================================================
-- 00019_cashfree_migration.sql
--
-- Adds the columns the Cashfree Subscriptions integration needs.
--
-- SAFETY NOTES
--   * Purely ADDITIVE. No column is dropped, renamed or altered.
--   * Every existing payu_* column is left exactly as it is, so the current
--     PayU code keeps working until the new code is deployed, and so the
--     historical PayU references stay available for support and refunds.
--   * All new columns are nullable with no default, so existing rows are
--     untouched and no table rewrite happens.
--   * Idempotent: safe to run more than once.
--
-- BLAST RADIUS
--   If this migration is wrong, nothing breaks for existing users — the new
--   columns are simply unused until the application code reads them. The
--   risk sits entirely in the code that follows, not here.
--
-- DEPLOY ORDER
--   This migration runs and is VERIFIED before any Cashfree application code
--   is deployed. Code that writes to a column that does not exist fails for
--   every customer at once.
-- ============================================================================

begin;

-- ── 1. New columns on subscriptions ─────────────────────────────────────────

alter table public.subscriptions
  -- The subscription_id WE generate and send to Cashfree. This is the key we
  -- use for every subsequent API call (fetch, charge, cancel).
  add column if not exists cashfree_subscription_id text,

  -- Cashfree's own internal reference (cf_subscription_id). Stored for support
  -- tickets and dashboard lookups only — never used as an API key.
  add column if not exists cashfree_sub_ref text,

  -- payment_id of the most recent charge we raised.
  add column if not exists cashfree_payment_id text,

  -- authorization_reference from Cashfree: UMN for UPI AutoPay, UMRN for
  -- eNACH, enrollment ID for cards. This is what a bank asks for when a
  -- customer disputes or wants to cancel at their end.
  add column if not exists cashfree_auth_ref text,

  -- Which payment instrument the mandate was created on (upi / enach / card).
  -- Needed because the charge cut-off rules differ per method.
  add column if not exists cashfree_payment_group text,

  -- The billing date we have ALREADY raised a charge for.
  --
  -- WHY THIS EXISTS: Cashfree will not debit UPI AutoPay same-day. A charge
  -- must be scheduled for T+1 at the earliest, which means the cron raises it
  -- a day BEFORE next_billing_date. The old PayU optimistic lock (pushing
  -- next_billing_date forward on claim) cannot express "raised, waiting to
  -- settle" and would re-raise the same charge the next day.
  add column if not exists cashfree_charge_raised_for timestamptz;

-- ── 2. Lookup index ─────────────────────────────────────────────────────────
-- The webhook arrives with subscription_id and has to find the row fast.
-- Partial index: only rows that actually have a Cashfree mandate.

create unique index if not exists subscriptions_cashfree_subscription_id_key
  on public.subscriptions (cashfree_subscription_id)
  where cashfree_subscription_id is not null;

-- ── 3. Documentation ────────────────────────────────────────────────────────

comment on column public.subscriptions.cashfree_subscription_id is
  'Merchant-side subscription_id sent to Cashfree. Primary key for all Cashfree API calls.';
comment on column public.subscriptions.cashfree_sub_ref is
  'Cashfree cf_subscription_id. Reference only — for dashboard and support lookups.';
comment on column public.subscriptions.cashfree_auth_ref is
  'Mandate reference: UMN (UPI AutoPay), UMRN (eNACH) or enrollment ID (cards).';
comment on column public.subscriptions.cashfree_charge_raised_for is
  'next_billing_date for which a charge has already been raised. Prevents double-charging, since Cashfree charges settle a day or more after being raised.';

commit;

-- ============================================================================
-- VERIFICATION — run these AFTER applying, before deploying any code.
-- Do not use information_schema.routines; it reports NULL regardless of
-- content and gives false negatives.
-- ============================================================================

-- 1. All six columns present?
--    Expect exactly 6 rows.
--
-- select column_name, data_type, is_nullable
-- from information_schema.columns
-- where table_schema = 'public'
--   and table_name   = 'subscriptions'
--   and column_name like 'cashfree_%'
-- order by column_name;

-- 2. Index created?
--    Expect 1 row.
--
-- select indexname, indexdef
-- from pg_indexes
-- where schemaname = 'public'
--   and tablename  = 'subscriptions'
--   and indexname  = 'subscriptions_cashfree_subscription_id_key';

-- 3. No existing row was touched?
--    Expect 0.
--
-- select count(*) as rows_with_cashfree_data
-- from public.subscriptions
-- where cashfree_subscription_id is not null;

-- 4. Sanity-check the live status values the renewal cron depends on.
--    Live subscriptions are 'active' OR 'trialing'. Any gate written as
--    status = 'active' silently excludes every paying trial customer.
--
-- select status, count(*) from public.subscriptions group by 1 order by 2 desc;
-- select plan,   count(*) from public.subscriptions group by 1 order by 2 desc;

-- 5. PayU columns untouched?
--    Compare this count to what you saw before the migration.
--
-- select count(*) as rows_with_payu_mandate
-- from public.subscriptions
-- where payu_subid is not null;
