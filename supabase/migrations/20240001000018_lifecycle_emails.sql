-- ============================================================================
-- 20240001000018_lifecycle_emails.sql
--
-- Send log for lifecycle emails, plus an unsubscribe flag.
--
-- WHY A LOG TABLE RATHER THAN MORE TIMESTAMP COLUMNS
--   The existing pattern is one column per email (profiles.welcome_email_sent_at,
--   subscriptions.renewal_reminder_for). That works for one-off emails but not
--   for these four, because they repeat on different rules:
--
--     first_post    - once per user, ever
--     comeback      - at most once every 30 days
--     trial_ending  - once per trial (keyed on the trial's end date)
--     credit_cap    - once per billing period (keyed on period end)
--
--   A (user_id, email_type, dedupe_key) unique constraint expresses all four
--   without adding a column per email, and makes "has this already gone out?"
--   a single question instead of four different ones.
--
-- BLAST RADIUS
--   Purely additive: one new table, one new column on profiles. No existing
--   row is read or written. Nothing sends until the edge function is deployed
--   AND scheduled AND taken out of dry-run.
-- ============================================================================

begin;

-- ── 1. Send log ─────────────────────────────────────────────────────────────

create table if not exists public.email_sends (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  email_type  text not null,

  -- Scopes the "already sent" check.
  --   first_post   -> 'once'
  --   comeback     -> the ISO date it was sent (so the 30-day rule can look back)
  --   trial_ending -> the trial's end date
  --   credit_cap   -> the billing period's end date
  dedupe_key  text not null,

  resend_id   text,
  sent_at     timestamptz not null default now(),

  constraint email_sends_type_check
    check (email_type in ('first_post','comeback','trial_ending','credit_cap'))
);

-- The duplicate guard. Without this, a daily cron re-sends the same email
-- every morning to the same person until they unsubscribe or complain.
create unique index if not exists email_sends_user_type_key_idx
  on public.email_sends (user_id, email_type, dedupe_key);

create index if not exists email_sends_user_sent_idx
  on public.email_sends (user_id, sent_at desc);

comment on table public.email_sends is
  'One row per lifecycle email delivered. The unique index on (user_id, email_type, dedupe_key) is what prevents the daily cron from re-sending.';

-- ── 2. Unsubscribe flag ─────────────────────────────────────────────────────
-- These are marketing nudges, not transactional mail. Without a way out,
-- recipients mark them as spam, which damages deliverability for the emails
-- that genuinely matter - payment receipts and trial warnings.

alter table public.profiles
  add column if not exists lifecycle_emails_opted_out_at timestamptz;

comment on column public.profiles.lifecycle_emails_opted_out_at is
  'Set when the user unsubscribes from lifecycle emails. Null means subscribed. Does NOT suppress transactional mail (receipts, trial-ending warnings).';

-- ── 3. RLS ──────────────────────────────────────────────────────────────────
-- Only the service role writes here. Users may read their own rows so a
-- preferences screen can show what was sent, if one is ever built.

alter table public.email_sends enable row level security;

drop policy if exists "email_sends_select_own" on public.email_sends;
create policy "email_sends_select_own"
  on public.email_sends for select
  to authenticated
  using (user_id = auth.uid());

commit;

-- ============================================================================
-- VERIFICATION - run after applying, before deploying the function
-- ============================================================================

-- 1. Table and columns exist? Expect 6 rows.
-- select column_name, data_type, is_nullable
-- from information_schema.columns
-- where table_schema = 'public' and table_name = 'email_sends'
-- order by ordinal_position;

-- 2. Unique index present? Expect 1 row. This is the duplicate guard.
-- select indexname, indexdef from pg_indexes
-- where schemaname = 'public' and tablename = 'email_sends'
--   and indexname = 'email_sends_user_type_key_idx';

-- 3. Opt-out column on profiles? Expect 1 row.
-- select column_name from information_schema.columns
-- where table_schema = 'public' and table_name = 'profiles'
--   and column_name = 'lifecycle_emails_opted_out_at';

-- 4. Nothing sent yet. Expect 0.
-- select count(*) from public.email_sends;

-- 5. How many people could each email reach today? Run this BEFORE going live
--    so the first real send holds no surprises. These mirror the function's
--    own queries.
--
-- -- first_post: signed up 2-7 days ago, never generated anything
-- select count(*) from public.profiles p
-- where p.created_at between now() - interval '7 days' and now() - interval '2 days'
--   and p.email is not null
--   and p.lifecycle_emails_opted_out_at is null
--   and not exists (select 1 from public.content_generations g where g.user_id = p.id);
--
-- -- comeback: generated before, nothing in the last 7 days
-- select count(*) from public.profiles p
-- where p.email is not null
--   and p.lifecycle_emails_opted_out_at is null
--   and exists (select 1 from public.content_generations g where g.user_id = p.id)
--   and not exists (select 1 from public.content_generations g
--                   where g.user_id = p.id and g.created_at > now() - interval '7 days');
--
-- -- trial_ending: trialing, ends in the next 2 days
-- select count(*) from public.subscriptions s
-- where s.status = 'trialing'
--   and s.plan_expires_at between now() and now() + interval '2 days';
--
-- -- credit_cap: free tier, 8 or 9 of 10 used
-- select count(*) from public.subscriptions s
-- where s.plan in ('starter','free','trial')
--   and s.generations_used between 8 and 9;
