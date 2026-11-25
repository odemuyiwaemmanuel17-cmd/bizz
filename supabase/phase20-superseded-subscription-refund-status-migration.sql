-- HustleHub Phase 20: a superseded subscription is never assumed cancelled at
-- Paystack, and a refund is reported as partial or full.
-- Apply after phase19-past-due-cancellation-lifecycle-migration.sql.
--
-- WHY THIS MIGRATION EXISTS
--
-- 1. Upgrading a plan (Pro -> Business or Business -> Pro) starts a NEW Paystack
--    subscription. Phase 18/19's charge.success branch marked every other live
--    row of that owner locally 'cancelled' as soon as the new charge verified.
--    Paystack was never asked to disable the old subscription, and HustleHub
--    cannot ask: Paystack's `POST /subscription/disable` and
--    `POST /subscription/enable` both require the customer's `email_token`,
--    which is only ever sent to the customer. So the old subscription kept
--    charging while the local row said 'cancelled'. 'cancelled' is also a
--    terminal state everywhere in the app (no management link, not listed as
--    live), so the owner could no longer reach Paystack to stop it: exactly the
--    "cannot stop further payment attempts" defect phase 19 fixed for
--    `past_due`, reappearing during an upgrade.
--
--    A superseded subscription that still carries a Paystack subscription code
--    now becomes 'cancellation_pending' instead:
--      * it grants nothing (entitlement still reads only active/past_due),
--      * it stays in the owner's live list and stays manageable at Paystack,
--      * only the provider's own `subscription.disable` event ends it (expired),
--        which is the only proof that the old subscription can no longer charge.
--    Rows with no provider subscription code (pending/incomplete checkouts, or
--    a live row that was never linked to Paystack) keep the old 'cancelled'
--    transition: there is nothing left at the provider to cancel.
--
--    A charge that arrives for a 'cancellation_pending' subscription afterwards
--    is real money on a subscription that was replaced. It is parked as
--    'subscription_superseded' for reconciliation instead of reactivating the
--    old plan, so an upgrade can neither grant two plans at once nor silently
--    re-create the subscription the owner just replaced.
--
-- 2. `cancel_at_period_end` is only cleared when a verified payment proves that
--    renewal genuinely resumed: the payment's own `paid_at` is later than the
--    paid-through date that the cancellation was scheduled for. A non-renewing
--    Paystack subscription is not charged on the next payment date
--    (subscription.not_renew documentation), so a charge dated after that
--    boundary belongs to a renewal the provider restarted. A payment dated at or
--    before the boundary is the renewal that was already in flight when
--    cancellation was requested; it funds the period that was ending, so the
--    flag is preserved and the event carries `payment_after_non_renewal`.
--    Paystack documents no "renewal resumed" webhook (its event list is
--    subscription.create / subscription.disable / subscription.not_renew /
--    subscription.expiring_cards / invoice.* / charge.* / refund.*), so nothing
--    else is treated as proof of resumption. A payment whose own `paid_at` is
--    missing or unparseable cannot be ordered against the boundary at all, so
--    it preserves the flag too (annotated `payment_timestamp_unverified`)
--    rather than clearing it on a guess.
--
-- 3. A refund of part of a charge used to mark the whole transaction
--    'refunded'. The transaction now becomes 'partially_refunded' unless every
--    processed refund on it adds up to at least the charged amount, and
--    `refunded_amount_cents` records what was actually returned. A refund event
--    that carries no refund identifier is still parked on the webhook event as
--    'needs_reconciliation' (refund_id_missing): it cannot be applied, so there
--    is no amount to report against the transaction.
--
-- 4. `admin_platform_overview().confirmedPayments` counted only
--    status = 'succeeded', so a charge that was partly refunded vanished from
--    the "confirmed payments" figure even though most of the money arrived. It
--    now counts 'partially_refunded' too, matching the revenue figures in
--    admin_monetization_summary. A fully 'refunded' charge still does not count.
--
-- WHAT DOES NOT CHANGE
--   * No price, plan record, Paystack plan code, secret or environment value.
--   * No entitlement rule: 'cancellation_pending' and 'partially_refunded'
--     grant nothing, and has_monetization_entitlement stays exactly as phase 19
--     left it.
--   * No existing subscription status, provider code or transaction is
--     rewritten by this file itself. Rows that an earlier phase already marked
--     'cancelled' while superseded keep that state; they are found with:
--       select id, creator_id, plan_code, provider_subscription_id,
--              superseded_at, superseded_reason
--       from public.creator_subscriptions
--       where status = 'cancelled'
--         and superseded_at is not null
--         and nullif(trim(provider_subscription_id), '') is not null;
--     and must be resolved at Paystack by the operator or the owner.
--   * Legacy refunds are NOT rewritten. Before this phase any processed refund
--     set the whole transaction 'refunded', so a charge that was only partly
--     returned is already labelled 'refunded' with no recorded amount. Those
--     rows keep that label, and admin_monetization_summary keeps counting them
--     as fully refunded (refundedCents = amount_cents) while the partial sums
--     stay visible in payment_refunds. A charge refunded from this phase on can
--     never reach that state. Legacy rows are found with:
--       select t.id, t.provider_reference, t.amount_cents,
--              coalesce(sum(r.amount_cents) filter (where r.status = 'processed'), 0) as recorded_refunds
--       from public.payment_transactions t
--       left join public.payment_refunds r on r.transaction_id = t.id
--       where t.status = 'refunded'
--       group by t.id
--       having coalesce(sum(r.amount_cents) filter (where r.status = 'processed'), 0) < t.amount_cents;
--   * Webhook idempotency, ownership checks, plan/amount/currency verification
--     and refund scoping are preserved verbatim from phase 19.
--
-- COMPATIBILITY
--   * Phase 14/17/18/19: process_paystack_event keeps its 8-argument
--     signature, security definer, search_path and service_role grant.
--     admin_monetization_summary keeps its (timestamptz, timestamptz)
--     signature and authenticated grant. admin_platform_overview keeps its
--     no-argument signature, security definer, search_path and authenticated
--     grant, and every figure in it except confirmedPayments is copied from
--     phase 11 verbatim. The two CHECK constraints are re-created only to admit
--     the two new values, and the column added is nullable-free with a default
--     so existing rows stay valid.
--   * Application mirrors that must stay in agreement with this file:
--     web/api/_paystack.mjs (isCancellableSubscription),
--     web/api/paystack/transactions.mjs (live list),
--     web/src/lib/monetization.ts (labels, eligibility, hasPaidAccess).
--
-- ROLLBACK
--   Re-running phase19-... restores the previous function bodies. The two new
--   status values and `refunded_amount_cents` are additive and harmless to the
--   older bodies, which never write them.
--
-- This file was prepared but NOT executed. Applying it is a separate approval.

begin;

-- ---------------------------------------------------------------------------
-- 1. Explicit states instead of implying a provider fact we do not have
-- ---------------------------------------------------------------------------

-- 'cancellation_pending': a subscription replaced by a newer one whose
-- Paystack subscription has not been confirmed disabled. It is not entitled,
-- but it is still live at the provider and therefore still manageable.
alter table public.creator_subscriptions drop constraint if exists creator_subscriptions_status_check;
alter table public.creator_subscriptions add constraint creator_subscriptions_status_check
  check (status in ('incomplete', 'pending', 'active', 'past_due', 'cancelled', 'expired', 'needs_reconciliation', 'cancellation_pending'));

-- 'partially_refunded': some, but not all, of the charge was returned.
alter table public.payment_transactions drop constraint if exists payment_transactions_status_check;
alter table public.payment_transactions add constraint payment_transactions_status_check
  check (status in ('pending', 'succeeded', 'failed', 'refunded', 'cancelled', 'needs_reconciliation', 'partially_refunded'));

-- The amount actually returned, summed from processed provider refunds. It is
-- what makes a partial refund reportable instead of rounded up to a full one.
alter table public.payment_transactions add column if not exists refunded_amount_cents bigint not null default 0;

create or replace function public.process_paystack_event(
  p_event_id text,
  p_event_type text,
  p_reference text,
  p_status text,
  p_amount_cents bigint,
  p_currency text,
  p_payload jsonb,
  p_provider_plan_code text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  event_row public.payment_webhook_events%rowtype;
  transaction_row public.payment_transactions%rowtype;
  subscription_row record;
  subscription_id uuid;
  renewal_subscription_id uuid;
  renewal_creator_id uuid;
  promotion_id uuid;
  order_id uuid;
  plan_interval text;
  expected_amount bigint;
  expected_currency text;
  stored_customer_code text;
  subscription_code text;
  customer_code text;
  match_count integer;
  reason text;
  refund_id text;
  refund_amount bigint;
  refund_currency text;
  refund_status text;
  next_status text;
  affected integer;
  failure_at timestamptz;
  verified_plan jsonb;
  payment_at timestamptz;
  renewed boolean;
  refunded_total bigint;
  refunds_fully boolean;
begin
  if nullif(trim(coalesce(p_event_id, '')), '') is null then
    raise exception 'Paystack event ID is required.';
  end if;

  insert into public.payment_webhook_events(provider, provider_event_id, event_type, payload_hash, payload, status)
  values (
    'paystack', p_event_id, p_event_type,
    encode(digest(coalesce(p_payload, '{}'::jsonb)::text, 'sha256'), 'hex'),
    coalesce(p_payload, '{}'::jsonb), 'received'
  )
  on conflict (provider, provider_event_id) do nothing
  returning * into event_row;
  if event_row.id is null then
    return jsonb_build_object('duplicate', true);
  end if;

  subscription_code := nullif(coalesce(p_payload #>> '{data,subscription_code}', p_payload #>> '{data,subscription,subscription_code}', ''), '');
  customer_code := nullif(p_payload #>> '{data,customer,customer_code}', '');

  -- -------------------------------------------------------------------------
  -- Successful charges
  -- -------------------------------------------------------------------------
  if p_event_type in ('charge.success', 'transaction.success') then
    if nullif(trim(coalesce(p_reference, '')), '') is null then
      update public.payment_webhook_events set status = 'ignored', processed_at = now(), error_message = 'Payment reference missing.' where id = event_row.id;
      return jsonb_build_object('ignored', true, 'reason', 'reference_missing');
    end if;

    select * into transaction_row
    from public.payment_transactions
    where provider = 'paystack' and provider_reference = p_reference
    for update;

    if transaction_row.id is null then
      -- No local transaction. Only an exact, unique Paystack subscription code
      -- may attribute the charge to an account; a customer code or email can
      -- never create that association.
      if subscription_code is null then
        update public.payment_webhook_events
        set status = 'needs_reconciliation', processed_at = now(),
            error_message = 'unknown_charge: successful charge has no local transaction and no subscription code.'
        where id = event_row.id;
        return jsonb_build_object('reconciliation_required', true, 'reason', 'unknown_charge');
      end if;

      select count(*) into match_count
      from public.creator_subscriptions s
      where s.provider = 'paystack' and s.provider_subscription_id = subscription_code;

      if match_count <> 1 then
        update public.payment_webhook_events
        set status = 'needs_reconciliation', processed_at = now(),
            error_message = 'unknown_renewal: subscription code is not linked to exactly one local subscription.'
        where id = event_row.id;
        return jsonb_build_object('reconciliation_required', true, 'reason', 'unknown_renewal');
      end if;

      select s.id, s.creator_id, s.provider_customer_code
      into renewal_subscription_id, renewal_creator_id, stored_customer_code
      from public.creator_subscriptions s
      where s.provider = 'paystack' and s.provider_subscription_id = subscription_code;

      if customer_code is not null and stored_customer_code is not null and customer_code <> stored_customer_code then
        update public.payment_webhook_events
        set status = 'needs_reconciliation', processed_at = now(),
            error_message = 'renewal_customer_mismatch: Paystack customer does not match the linked subscription owner.'
        where id = event_row.id;
        return jsonb_build_object('reconciliation_required', true, 'reason', 'renewal_customer_mismatch');
      end if;

      select p.price_cents, upper(p.currency)
      into expected_amount, expected_currency
      from public.creator_subscriptions s
      join public.monetization_plans p on p.code = s.plan_code
      where s.id = renewal_subscription_id;

      if expected_amount is null or expected_currency is null
        or p_amount_cents is distinct from expected_amount
        or upper(coalesce(p_currency, '')) is distinct from expected_currency then
        update public.payment_webhook_events
        set status = 'needs_reconciliation', processed_at = now(),
            error_message = 'renewal_amount_mismatch: charge amount or currency does not match the linked plan.'
        where id = event_row.id;
        return jsonb_build_object('reconciliation_required', true, 'reason', 'renewal_amount_mismatch');
      end if;

      insert into public.payment_transactions(
        buyer_id, creator_id, transaction_kind, status, amount_cents, currency,
        platform_fee_cents, creator_net_cents, provider, provider_reference,
        idempotency_key, metadata
      ) values (
        renewal_creator_id, renewal_creator_id, 'subscription', 'pending', p_amount_cents, upper(p_currency),
        0, 0, 'paystack', p_reference, p_reference,
        jsonb_build_object('hustlehub_kind', 'subscription_renewal', 'subscription_id', renewal_subscription_id, 'user_id', renewal_creator_id)
      )
      on conflict (provider, provider_reference) do nothing;

      select * into transaction_row
      from public.payment_transactions
      where provider = 'paystack' and provider_reference = p_reference
      for update;

      if transaction_row.id is null then
        update public.payment_webhook_events
        set status = 'needs_reconciliation', processed_at = now(),
            error_message = 'renewal_transaction_missing: renewal transaction could not be recorded.'
        where id = event_row.id;
        return jsonb_build_object('reconciliation_required', true, 'reason', 'renewal_transaction_missing');
      end if;
      subscription_id := renewal_subscription_id;
    end if;

    -- 'partially_refunded' is settled too: it must never be re-applied as a
    -- pending charge, and a duplicate delivery must stay a no-op.
    if transaction_row.status in ('succeeded', 'refunded', 'partially_refunded') then
      update public.payment_webhook_events set status = 'processed', processed_at = now(), error_message = 'Transaction already finalized.' where id = event_row.id;
      return jsonb_build_object('duplicate', true);
    end if;

    -- A successful charge for an intent that was superseded or previously
    -- failed is real money: flag it for review instead of discarding it.
    if transaction_row.status in ('cancelled', 'failed') and p_status = 'success' then
      update public.payment_transactions
      set status = 'needs_reconciliation',
          verification_status = 'reconciliation_required',
          reconciliation_reason = 'late_charge_on_closed_intent',
          verified_provider_plan_code = p_provider_plan_code,
          verified_amount_cents = p_amount_cents,
          verified_currency = upper(coalesce(p_currency, '')),
          verified_at = now(),
          failure_reason = coalesce(failure_reason, 'Paystack charge arrived after the local payment intent was closed; manual reconciliation required.'),
          metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
            'verified_paystack_plan_code', p_provider_plan_code,
            'verified_amount_cents', p_amount_cents,
            'verified_currency', upper(coalesce(p_currency, '')),
            'paystack_reference', p_reference,
            'paystack_customer_code', customer_code,
            'paystack_subscription_code', subscription_code),
          updated_at = now()
      where id = transaction_row.id;
      update public.payment_webhook_events
      set status = 'needs_reconciliation', processed_at = now(),
          error_message = 'reconciliation_required: late_charge_on_closed_intent'
      where id = event_row.id;
      return jsonb_build_object('reconciliation_required', true, 'reason', 'late_charge_on_closed_intent');
    end if;

    if transaction_row.status <> 'pending' then
      update public.payment_webhook_events set status = 'processed', processed_at = now(), error_message = 'Transaction already finalized.' where id = event_row.id;
      return jsonb_build_object('duplicate', true);
    end if;

    if (transaction_row.transaction_kind = 'subscription' and coalesce(transaction_row.metadata ->> 'hustlehub_kind', '') not in ('subscription', 'subscription_renewal'))
      or (transaction_row.transaction_kind = 'promotion' and coalesce(transaction_row.metadata ->> 'hustlehub_kind', '') <> 'promotion') then
      update public.payment_webhook_events set status = 'failed', processed_at = now(), error_message = 'Transaction purpose mismatch.' where id = event_row.id;
      return jsonb_build_object('failed', true, 'reason', 'purpose_mismatch');
    end if;

    if p_status is distinct from 'success' then
      update public.payment_transactions
      set status = 'failed', verification_status = 'rejected',
          failure_reason = 'Paystack reported an unsuccessful payment.', updated_at = now()
      where id = transaction_row.id and status = 'pending';
      subscription_id := coalesce(subscription_id, nullif(transaction_row.metadata ->> 'subscription_id', '')::uuid);
      if subscription_id is not null then
        update public.creator_subscriptions set status = 'incomplete', updated_at = now() where id = subscription_id and status = 'pending';
      end if;
      update public.payment_webhook_events set status = 'processed', processed_at = now() where id = event_row.id;
      return jsonb_build_object('failed', true, 'reason', 'status_not_success');
    end if;

    verified_plan := jsonb_build_object(
      'verified_paystack_plan_code', p_provider_plan_code,
      'verified_amount_cents', p_amount_cents,
      'verified_currency', upper(coalesce(p_currency, '')),
      'paystack_reference', p_reference,
      'paystack_customer_code', customer_code,
      'paystack_subscription_code', subscription_code
    );

    if transaction_row.transaction_kind = 'subscription' then
      subscription_id := coalesce(subscription_id, nullif(transaction_row.metadata ->> 'subscription_id', '')::uuid);

      if subscription_id is null then
        reason := 'subscription_reference_missing';
      else
        select s.id, s.creator_id, s.status as subscription_status,
               s.cancel_at_period_end, s.current_period_end,
               p.code as plan_code, p.name as plan_name,
               p.price_cents, upper(p.currency) as plan_currency,
               p.billing_interval, p.paystack_plan_code
        into subscription_row
        from public.creator_subscriptions s
        join public.monetization_plans p on p.code = s.plan_code
        where s.id = subscription_id;

        if not found then
          reason := 'subscription_not_found';
        elsif subscription_row.creator_id <> transaction_row.buyer_id then
          reason := 'subscription_owner_mismatch';
        elsif subscription_row.subscription_status = 'cancellation_pending' then
          -- The owner replaced this subscription with a newer one and its
          -- Paystack subscription has not been confirmed disabled. A charge on
          -- it is money the owner did not intend to spend: record it for a
          -- refund decision instead of reactivating the replaced plan next to
          -- the plan they upgraded to.
          reason := 'subscription_superseded';
        elsif subscription_row.subscription_status in ('cancelled', 'expired') then
          -- subscription.disable (or a full refund, or a legacy supersession)
          -- already ended this subscription. A charge delivered afterwards is a
          -- late, retried or replayed payment whose provider event is older than
          -- the state we hold, and Paystack documents no event that proves the
          -- customer re-enabled it. The recorded state must not be overwritten
          -- by a stale delivery, so the money is parked for a refund decision
          -- instead of silently granting a plan the provider has stopped.
          reason := 'subscription_ended';
        elsif customer_code is not null and exists (
          select 1 from public.creator_subscriptions other
          where other.provider = 'paystack'
            and other.provider_customer_code = customer_code
            and other.creator_id <> transaction_row.buyer_id
        ) then
          reason := 'provider_customer_conflict';
        elsif subscription_row.paystack_plan_code is null then
          reason := 'plan_code_not_configured';
        elsif p_provider_plan_code is null then
          reason := 'paystack_plan_code_missing';
        elsif p_provider_plan_code <> subscription_row.paystack_plan_code then
          reason := 'paystack_plan_mismatch';
        elsif transaction_row.metadata ->> 'plan_code' is not null
          and transaction_row.metadata ->> 'plan_code' <> subscription_row.plan_code then
          reason := 'subscription_plan_mismatch';
        elsif p_amount_cents is distinct from subscription_row.price_cents then
          reason := 'plan_amount_mismatch';
        elsif upper(coalesce(p_currency, '')) is distinct from subscription_row.plan_currency then
          reason := 'plan_currency_mismatch';
        elsif transaction_row.amount_cents <> subscription_row.price_cents then
          reason := 'stale_local_amount';
        elsif subscription_row.billing_interval not in ('month', 'year') then
          reason := 'plan_interval_invalid';
        end if;
      end if;
    else
      if p_amount_cents is distinct from transaction_row.amount_cents then
        reason := 'amount_mismatch';
      elsif upper(coalesce(p_currency, '')) is distinct from upper(transaction_row.currency) then
        reason := 'currency_mismatch';
      end if;
    end if;

    if reason is not null then
      -- A successful charge that does not match the local payment intent is
      -- never discarded and never activates an entitlement: it is parked in a
      -- reviewable reconciliation state with the verified provider values.
      update public.payment_transactions
      set status = 'needs_reconciliation',
          verification_status = 'reconciliation_required',
          reconciliation_reason = reason,
          verified_provider_plan_code = p_provider_plan_code,
          verified_amount_cents = p_amount_cents,
          verified_currency = upper(coalesce(p_currency, '')),
          verified_at = now(),
          failure_reason = coalesce(failure_reason, 'Paystack charge does not match the local payment intent; manual reconciliation required.'),
          metadata = coalesce(metadata, '{}'::jsonb) || verified_plan,
          updated_at = now()
      where id = transaction_row.id;

      if subscription_id is not null then
        update public.creator_subscriptions
        set status = 'needs_reconciliation', updated_at = now()
        where id = subscription_id and status in ('pending', 'incomplete');
      end if;

      update public.payment_webhook_events
      set status = 'needs_reconciliation', processed_at = now(),
          error_message = 'reconciliation_required: ' || reason
      where id = event_row.id;

      return jsonb_build_object('reconciliation_required', true, 'reason', reason);
    end if;

    -- A malformed provider timestamp must not abort a verified charge: the
    -- money is real and every other check already passed. It is parsed once
    -- here, safely. A value that cannot be read leaves payment_at null, which
    -- the renewal comparison below treats as unproven rather than as "now".
    payment_at := null;
    begin
      payment_at := nullif(p_payload #>> '{data,paid_at}', '')::timestamptz;
    exception when others then
      payment_at := null;
    end;

    update public.payment_transactions
    set status = 'succeeded',
        verification_status = 'verified',
        reconciliation_reason = null,
        verified_provider_plan_code = p_provider_plan_code,
        verified_amount_cents = p_amount_cents,
        verified_currency = upper(coalesce(p_currency, '')),
        verified_at = now(),
        paid_at = coalesce(payment_at, now()),
        payment_channel = p_payload #>> '{data,channel}',
        provider_customer_code = coalesce(customer_code, provider_customer_code),
        provider_subscription_code = coalesce(subscription_code, provider_subscription_code),
        metadata = coalesce(metadata, '{}'::jsonb) || verified_plan,
        updated_at = now()
    where id = transaction_row.id and status = 'pending';

    if subscription_id is not null then
      plan_interval := subscription_row.billing_interval;

      -- Did this payment fund a period BEYOND the one already paid for? A
      -- non-renewing Paystack subscription is not charged on the next payment
      -- date, so a payment dated after the paid-through date that the
      -- cancellation was scheduled for can only belong to a renewal the
      -- provider restarted. A payment dated at or before that boundary funded
      -- the period that was ending (the renewal already in flight when
      -- cancellation was requested), so it must leave the flag alone.
      --
      -- Only the provider's own timestamp can prove the payment is later than
      -- the boundary. Without a parseable one there is nothing to compare, so
      -- the flag is preserved: an unreadable timestamp is never evidence that
      -- renewal resumed. payment_at was parsed safely above.
      renewed := payment_at is not null
        and subscription_row.cancel_at_period_end = true
        and subscription_row.current_period_end is not null
        and payment_at > subscription_row.current_period_end;

      -- A subscription replaced by this verified one is ended locally only when
      -- there is nothing left at Paystack that could charge. A live Paystack row
      -- is never marked 'cancelled' here: this server never asked Paystack to
      -- disable it (that call needs the customer's email token), so 'cancelled'
      -- would both hide a subscription that can still charge and remove the
      -- owner's only route to stop it. It becomes 'cancellation_pending': no
      -- entitlement, still listed, still manageable, ended only by the
      -- provider's own subscription.disable event.
      --
      -- A row whose provider subscription is the one this charge belongs to is
      -- never touched: a plan change that reuses one provider subscription must
      -- not be marked as its own replacement. When the charge carries no code the
      -- comparison cannot prove they differ, so the row is treated as live and
      -- left cancellable rather than assumed stopped.
      update public.creator_subscriptions
      set status = 'cancellation_pending',
          superseded_at = now(),
          superseded_by = subscription_id,
          superseded_reason = 'Replaced by a verified subscription; Paystack cancellation not yet confirmed.',
          updated_at = now()
      where creator_id = transaction_row.buyer_id
        and id <> subscription_id
        and provider = 'paystack'
        and status in ('active', 'past_due')
        and nullif(trim(provider_subscription_id), '') is not null
        and provider_subscription_id is distinct from subscription_code;

      -- Everything else has no live provider subscription to stop: unconfirmed
      -- checkouts, and live rows that were never linked to Paystack. Rows
      -- awaiting reconciliation are left untouched for human review.
      update public.creator_subscriptions
      set status = 'cancelled',
          superseded_at = now(),
          superseded_by = subscription_id,
          superseded_reason = 'Replaced by a verified subscription.',
          updated_at = now()
      where creator_id = transaction_row.buyer_id
        and id <> subscription_id
        and status in ('active', 'pending', 'past_due', 'incomplete');

      update public.creator_subscriptions
      set status = 'active',
          current_period_start = now(),
          current_period_end = now() + case when plan_interval = 'year' then interval '1 year' else interval '1 month' end,
          last_payment_at = now(),
          provider = 'paystack',
          provider_plan_code = subscription_row.paystack_plan_code,
          provider_subscription_id = coalesce(subscription_code, provider_subscription_id),
          provider_customer_code = coalesce(customer_code, provider_customer_code),
          provider_authorization_code = coalesce(p_payload #>> '{data,authorization,authorization_code}', provider_authorization_code),
          -- Only a resumed renewal clears a scheduled cancellation. Every other
          -- verification extends the paid period and leaves the flag intact.
          cancel_at_period_end = case when renewed then false else cancel_at_period_end end,
          superseded_at = null,
          superseded_by = null,
          superseded_reason = null,
          updated_at = now()
      where id = subscription_id;

      -- The audit trail says which of the two readings was applied, so an
      -- operator can tell an in-flight payment from a genuine resumption without
      -- re-deriving it from timestamps later.
      if renewed then
        update public.payment_webhook_events
        set error_message = 'renewal_resumed: a verified payment dated after the cancelled paid-through date was applied, so cancel_at_period_end was cleared.'
        where id = event_row.id;
      elsif subscription_row.cancel_at_period_end and payment_at is null then
        update public.payment_webhook_events
        set error_message = 'payment_timestamp_unverified: data.paid_at was missing or unparseable, so this payment could not be proven to follow the cancelled paid-through date; cancel_at_period_end is preserved.'
        where id = event_row.id;
      elsif subscription_row.cancel_at_period_end then
        update public.payment_webhook_events
        set error_message = 'payment_after_non_renewal: a verified payment funded the period that was already scheduled to end; cancel_at_period_end is preserved.'
        where id = event_row.id;
      end if;
    end if;

    promotion_id := nullif(transaction_row.metadata ->> 'promotion_order_id', '')::uuid;
    order_id := nullif(transaction_row.metadata ->> 'marketplace_order_id', '')::uuid;
    if promotion_id is not null then
      update public.promotion_orders o
      set status = 'active', starts_at = now(), ends_at = now() + make_interval(days => p.duration_days), updated_at = now()
      from public.promotion_packages p
      where o.id = promotion_id and o.package_id = p.id and o.status = 'pending_payment';
    end if;
    if order_id is not null then
      update public.marketplace_orders set status = 'paid', updated_at = now() where id = order_id and status = 'pending_payment';
    end if;

    update public.payment_webhook_events set status = 'processed', processed_at = now() where id = event_row.id;
    return jsonb_build_object('processed', true);
  end if;

  -- -------------------------------------------------------------------------
  -- Failed charges
  -- -------------------------------------------------------------------------
  if p_event_type in ('invoice.payment_failed', 'charge.failed') then
    update public.payment_transactions
    set status = 'failed', verification_status = 'rejected',
        failure_reason = coalesce(p_payload #>> '{data,gateway_response}', 'Paystack payment failed'), updated_at = now()
    where provider = 'paystack' and provider_reference = p_reference and status = 'pending';

    -- A failed attempt only means the NEXT renewal is unpaid. It must never
    -- demote a subscription that has since renewed successfully, which happens
    -- when a slow, retried or replayed delivery arrives after charge.success.
    -- The provider timestamp is compared with the last verified payment; an
    -- unparseable timestamp leaves the guard inactive instead of failing the
    -- whole webhook.
    failure_at := null;
    begin
      failure_at := nullif(p_payload #>> '{data,created_at}', '')::timestamptz;
    exception when others then
      failure_at := null;
    end;

    -- Idempotent by state: a duplicate failure for an already past-due row
    -- changes nothing, and an expired or cancelled row is never resurrected.
    --
    -- A dated failure is authoritative: it demotes unless a verified payment
    -- landed after it. An undated failure cannot be ordered against
    -- last_payment_at at all, so it may only demote a row whose paid period is
    -- not still running. Revoking a period that was already paid for is never
    -- the safe reading of an ambiguous event.
    update public.creator_subscriptions
    set status = 'past_due', updated_at = now()
    where provider = 'paystack'
      and provider_subscription_id = subscription_code
      and status = 'active'
      and (
        (failure_at is not null and (last_payment_at is null or last_payment_at <= failure_at))
        or (
          failure_at is null
          and (last_payment_at is null or current_period_end is null or current_period_end <= now())
        )
      );
    get diagnostics affected = row_count;

    -- Ambiguity is recorded on the event rather than turned into a
    -- reconciliation state: no money is unaccounted for, and access is still
    -- bounded by the subscription's own paid-through date.
    if failure_at is null then
      update public.payment_webhook_events
      set error_message = 'failure_timestamp_missing: data.created_at was missing or unparseable, so only subscriptions outside a running paid period were marked past due (' || affected || ' row(s)).'
      where id = event_row.id;
    end if;

    update public.payment_webhook_events set status = 'processed', processed_at = now() where id = event_row.id;
    return jsonb_build_object('processed', true);
  end if;

  -- -------------------------------------------------------------------------
  -- Subscription lifecycle: exact subscription code only
  -- -------------------------------------------------------------------------
  if p_event_type = 'subscription.create' then
    if subscription_code is null then
      update public.payment_webhook_events set status = 'ignored', processed_at = now(), error_message = 'subscription.create carried no subscription code.' where id = event_row.id;
      return jsonb_build_object('ignored', true, 'reason', 'subscription_code_missing');
    end if;

    select count(*) into match_count
    from public.creator_subscriptions s
    where s.provider = 'paystack' and s.provider_subscription_id = subscription_code;

    if match_count = 0 then
      -- First charge ordering: Paystack emits subscription.create before
      -- charge.success. Linkage is completed by charge.success using the local
      -- transaction reference; no user is inferred from customer data.
      update public.payment_webhook_events
      set status = 'ignored', processed_at = now(),
          error_message = 'subscription.create arrived before charge verification; linkage is completed by charge.success.'
      where id = event_row.id;
      return jsonb_build_object('ignored', true, 'reason', 'subscription_not_yet_linked');
    end if;

    if match_count > 1 then
      update public.payment_webhook_events
      set status = 'needs_reconciliation', processed_at = now(),
          error_message = 'subscription.create: subscription code matches more than one local subscription.'
      where id = event_row.id;
      return jsonb_build_object('reconciliation_required', true, 'reason', 'subscription_ambiguous');
    end if;

    select s.id, s.creator_id, s.provider_customer_code, p.paystack_plan_code
    into subscription_row
    from public.creator_subscriptions s
    join public.monetization_plans p on p.code = s.plan_code
    where s.provider = 'paystack' and s.provider_subscription_id = subscription_code;

    if not found then
      update public.payment_webhook_events
      set status = 'needs_reconciliation', processed_at = now(),
          error_message = 'subscription.create: linked subscription has no local plan record.'
      where id = event_row.id;
      return jsonb_build_object('reconciliation_required', true, 'reason', 'subscription_plan_missing');
    end if;

    if p_provider_plan_code is not null
      and subscription_row.paystack_plan_code is not null
      and p_provider_plan_code <> subscription_row.paystack_plan_code then
      update public.payment_webhook_events
      set status = 'needs_reconciliation', processed_at = now(),
          error_message = 'subscription.create: Paystack plan does not match the local plan.'
      where id = event_row.id;
      return jsonb_build_object('reconciliation_required', true, 'reason', 'paystack_plan_mismatch');
    end if;

    if customer_code is not null and exists (
      select 1 from public.creator_subscriptions other
      where other.provider = 'paystack'
        and other.provider_customer_code = customer_code
        and other.creator_id <> subscription_row.creator_id
    ) then
      update public.payment_webhook_events
      set status = 'needs_reconciliation', processed_at = now(),
          error_message = 'subscription.create: Paystack customer is linked to another account.'
      where id = event_row.id;
      return jsonb_build_object('reconciliation_required', true, 'reason', 'provider_customer_conflict');
    end if;

    update public.creator_subscriptions
    set provider = 'paystack',
        provider_customer_code = coalesce(customer_code, provider_customer_code),
        provider_plan_code = coalesce(subscription_row.paystack_plan_code, provider_plan_code),
        updated_at = now()
    where id = subscription_row.id;

    update public.payment_webhook_events set status = 'processed', processed_at = now() where id = event_row.id;
    return jsonb_build_object('processed', true);
  end if;

  -- -------------------------------------------------------------------------
  -- Cancellation lifecycle
  --
  -- subscription.not_renew only stops FUTURE renewals. Paystack is explicit
  -- that the subscription stays usable until the paid period ends, so paid
  -- entitlement must survive: status stays 'active' and expiry happens later
  -- through expire_due_creator_subscriptions(). Marking it 'cancelled' here
  -- would revoke a period the user has already paid for.
  --
  -- subscription.disable is the terminal state and does end entitlement, but
  -- only for rows that represent a real provider subscription (active,
  -- past_due or a legacy 'cancelled'): an out-of-order or duplicated disable
  -- must never overwrite a newer, more advanced lifecycle state, and it must
  -- never erase a checkout or reconciliation state that a human still has to
  -- review.
  -- -------------------------------------------------------------------------
  if p_event_type in ('subscription.not_renew', 'subscription.disable') then
    if subscription_code is null then
      update public.payment_webhook_events
      set status = 'ignored', processed_at = now(), error_message = 'Cancellation event carried no subscription code.'
      where id = event_row.id;
      return jsonb_build_object('ignored', true, 'reason', 'subscription_code_missing');
    end if;

    if p_event_type = 'subscription.not_renew' then
      -- A 'cancellation_pending' row is included: the provider has now also
      -- stopped its renewals, which is progress worth recording accurately, but
      -- it is not the confirmation that ends the row (subscription.disable is).
      update public.creator_subscriptions
      set cancel_at_period_end = true, updated_at = now()
      where provider = 'paystack'
        and provider_subscription_id = subscription_code
        and status in ('active', 'past_due', 'cancellation_pending');
      get diagnostics affected = row_count;

      if affected = 0 then
        update public.payment_webhook_events
        set status = 'ignored', processed_at = now(), error_message = 'Non-renewal notice for a subscription that is no longer active.'
        where id = event_row.id;
        return jsonb_build_object('ignored', true, 'reason', 'subscription_not_active');
      end if;

      update public.payment_webhook_events set status = 'processed', processed_at = now() where id = event_row.id;
      return jsonb_build_object('processed', true, 'renewal_disabled', true);
    end if;

    -- subscription.disable is the ONLY proof that a superseded subscription can
    -- no longer charge, so 'cancellation_pending' is a valid source state here.
    update public.creator_subscriptions
    set status = 'expired', cancel_at_period_end = true, updated_at = now()
    where provider = 'paystack'
      and provider_subscription_id = subscription_code
      and status in ('active', 'past_due', 'cancelled', 'cancellation_pending');
    get diagnostics affected = row_count;

    if affected = 0 then
      update public.payment_webhook_events
      set status = 'ignored', processed_at = now(), error_message = 'Disable event for an expired, unverified or unknown subscription.'
      where id = event_row.id;
      return jsonb_build_object('ignored', true, 'reason', 'subscription_not_active');
    end if;

    update public.payment_webhook_events set status = 'processed', processed_at = now() where id = event_row.id;
    return jsonb_build_object('processed', true);
  end if;

  -- -------------------------------------------------------------------------
  -- Refunds
  -- -------------------------------------------------------------------------
  if p_event_type like 'refund.%' then
    select * into transaction_row
    from public.payment_transactions
    where provider = 'paystack'
      and provider_reference = coalesce(p_reference, p_payload #>> '{data,transaction_reference}')
    for update;
    if transaction_row.id is null then
      update public.payment_webhook_events set status = 'ignored', processed_at = now(), error_message = 'Refund transaction not found.' where id = event_row.id;
      return jsonb_build_object('ignored', true, 'reason', 'refund_transaction_not_found');
    end if;
    refund_id := coalesce(p_payload #>> '{data,id}', p_payload #>> '{data,refund_id}');

    -- A refund without its own provider identity cannot be deduplicated:
    -- every delivery would insert another refund row and re-apply its effect.
    -- Park it for review instead of guessing which refund it is.
    if nullif(trim(coalesce(refund_id, '')), '') is null then
      update public.payment_webhook_events
      set status = 'needs_reconciliation', processed_at = now(),
          error_message = 'refund_id_missing: Paystack refund event carries no refund identifier.'
      where id = event_row.id;
      return jsonb_build_object('reconciliation_required', true, 'reason', 'refund_id_missing');
    end if;

    refund_amount := coalesce(nullif(p_payload #>> '{data,amount}', '')::bigint, transaction_row.amount_cents);
    refund_currency := upper(coalesce(nullif(p_payload #>> '{data,currency}', ''), transaction_row.currency));
    refund_status := case
      when p_event_type = 'refund.processed' then 'processed'
      when p_event_type = 'refund.failed' then 'failed'
      when p_event_type = 'refund.processing' then 'processing'
      else 'pending'
    end;
    insert into public.payment_refunds(transaction_id, provider, provider_refund_id, amount_cents, currency, status, reason)
    values (transaction_row.id, 'paystack', refund_id, refund_amount, refund_currency, refund_status, p_payload #>> '{data,reason}')
    on conflict (provider, provider_refund_id) do update
      set status = excluded.status, reason = excluded.reason, updated_at = now();
    if p_event_type = 'refund.processed' then
      -- Refund reporting must not round a partial reversal up to a full one. The
      -- refunded total is read back from every PROCESSED refund recorded against
      -- this transaction, and payment_refunds is unique per provider refund id,
      -- so replaying this delivery cannot inflate it.
      select coalesce(sum(r.amount_cents), 0) into refunded_total
      from public.payment_refunds r
      where r.transaction_id = transaction_row.id
        and r.provider = 'paystack'
        and r.status = 'processed';
      refunds_fully := refunded_total >= transaction_row.amount_cents;

      update public.payment_transactions
      set status = case when refunds_fully then 'refunded' else 'partially_refunded' end,
          refunded_amount_cents = refunded_total,
          refunded_at = case when refunds_fully then coalesce(refunded_at, now()) else refunded_at end,
          updated_at = now()
      where id = transaction_row.id;

      -- A refund may only end the subscription its own refunded payment funded,
      -- and only when it fully reverses the charge for that subscription's
      -- CURRENT period. A partial refund leaves the plan alone, and a refund of
      -- an older period must not terminate a subscription whose newer payment
      -- is still what funds it. Rows awaiting review are never overwritten.
      subscription_id := nullif(transaction_row.metadata ->> 'subscription_id', '')::uuid;
      if subscription_id is not null
        and transaction_row.transaction_kind = 'subscription'
        and refunds_fully then
        update public.creator_subscriptions s
        set status = 'expired', cancel_at_period_end = true, updated_at = now()
        where s.id = subscription_id
          and s.status in ('active', 'past_due')
          and not exists (
            select 1
            from public.payment_transactions later
            where later.transaction_kind = 'subscription'
              and later.status in ('succeeded', 'refunded', 'partially_refunded')
              and later.id <> transaction_row.id
              and later.metadata ->> 'subscription_id' = subscription_id::text
              and later.created_at > transaction_row.created_at
          );
        get diagnostics affected = row_count;

        if affected = 0 then
          update public.payment_webhook_events
          set error_message = 'refund_recorded_only: the refunded charge is not the payment funding a live subscription period, so no subscription was terminated.'
          where id = event_row.id;
        end if;
      end if;
    end if;
    update public.payment_webhook_events set status = 'processed', processed_at = now() where id = event_row.id;
    return jsonb_build_object('processed', true);
  end if;

  update public.payment_webhook_events set status = 'ignored', processed_at = now() where id = event_row.id;
  return jsonb_build_object('ignored', true);
exception when others then
  update public.payment_webhook_events set status = 'failed', processed_at = now(), error_message = sqlerrm where id = event_row.id;
  raise;
end;
$$;

revoke all on function public.process_paystack_event(text, text, text, text, bigint, text, jsonb, text) from public, anon, authenticated;
grant execute on function public.process_paystack_event(text, text, text, text, bigint, text, jsonb, text) to service_role;

create or replace function public.admin_monetization_summary(
  p_from timestamptz default null,
  p_to timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  result jsonb;
begin
  if not public.is_verification_admin() then
    raise exception 'Verification administrator access required.';
  end if;
  select jsonb_build_object(
    'confirmedPromotionRevenueCents', coalesce(sum(case when transaction_kind = 'promotion' and status in ('succeeded', 'partially_refunded') then amount_cents else 0 end), 0),
    'confirmedSubscriptionRevenueCents', coalesce(sum(case when transaction_kind = 'subscription' and status in ('succeeded', 'partially_refunded') then amount_cents else 0 end), 0),
    'confirmedMarketplaceRevenueCents', coalesce(sum(case when transaction_kind in ('digital_product', 'collaboration') and status in ('succeeded', 'partially_refunded') then amount_cents else 0 end), 0),
    'confirmedGrossCents', coalesce(sum(case when status in ('succeeded', 'partially_refunded') then amount_cents else 0 end), 0),
    'confirmedPlatformFeesCents', coalesce(sum(case when status in ('succeeded', 'partially_refunded') then platform_fee_cents else 0 end), 0),
    'refundedCents', coalesce(sum(case when status = 'refunded' then amount_cents when status = 'partially_refunded' then refunded_amount_cents else 0 end), 0),
    'successfulTransactionCount', count(*) filter (where status in ('succeeded', 'partially_refunded')),
    'failedPaymentCount', count(*) filter (where status = 'failed'),
    'pendingPayoutsCents', coalesce((select sum(amount_cents) from public.creator_payouts where status in ('pending', 'processing')), 0),
    'byCurrency', coalesce((
      select jsonb_agg(jsonb_build_object(
        'currency', grouped.currency,
        'grossCents', grouped.gross_cents,
        'platformFeesCents', grouped.platform_fees_cents,
        'refundedCents', grouped.refunded_cents,
        'promotionCents', grouped.promotion_cents,
        'subscriptionCents', grouped.subscription_cents,
        'marketplaceCents', grouped.marketplace_cents
      ) order by grouped.currency)
      from (
        select currency,
          coalesce(sum(case when status in ('succeeded', 'partially_refunded') then amount_cents else 0 end), 0) as gross_cents,
          coalesce(sum(case when status in ('succeeded', 'partially_refunded') then platform_fee_cents else 0 end), 0) as platform_fees_cents,
          coalesce(sum(case when status = 'refunded' then amount_cents when status = 'partially_refunded' then refunded_amount_cents else 0 end), 0) as refunded_cents,
          coalesce(sum(case when transaction_kind = 'promotion' and status in ('succeeded', 'partially_refunded') then amount_cents else 0 end), 0) as promotion_cents,
          coalesce(sum(case when transaction_kind = 'subscription' and status in ('succeeded', 'partially_refunded') then amount_cents else 0 end), 0) as subscription_cents,
          coalesce(sum(case when transaction_kind in ('digital_product', 'collaboration') and status in ('succeeded', 'partially_refunded') then amount_cents else 0 end), 0) as marketplace_cents
        from public.payment_transactions
        where (p_from is null or created_at >= p_from)
          and (p_to is null or created_at < p_to)
        group by currency
      ) grouped
    ), '[]'::jsonb)
  ) into result
  from public.payment_transactions
  where (p_from is null or created_at >= p_from)
    and (p_to is null or created_at < p_to);
  return result;
end;
$$;
revoke all on function public.admin_monetization_summary(timestamptz, timestamptz) from public;
grant execute on function public.admin_monetization_summary(timestamptz, timestamptz) to authenticated;

-- Copied verbatim from phase 11 except 'confirmedPayments', which now counts a
-- partially refunded charge as a confirmed payment instead of dropping it.
create or replace function public.admin_platform_overview()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare result jsonb;
begin
  perform public.require_verification_admin();
  select jsonb_build_object(
    'totalUsers', (select count(*) from public.profiles),
    'newUsers', (select count(*) from public.profiles where created_at >= now() - interval '30 days'),
    'totalCreators', (select count(*) from public.profiles),
    'verifiedCreators', (select count(*) from public.profiles where is_verified = true),
    'publishedVideos', (select count(*) from public.creator_videos where status = 'published'),
    'totalListings', (select count(*) from public.listings),
    'activeListings', (select count(*) from public.listings where status = 'active'),
    'totalIdeas', (select count(*) from public.ideas),
    'validationVotes', (select count(*) from public.idea_votes),
    'likes', (select count(*) from public.video_likes),
    'saves', (select count(*) from public.saved_videos),
    'comments', (select count(*) from public.video_comments),
    'follows', (select count(*) from public.creator_follows),
    'pendingVerification', (select count(*) from public.creator_verification_requests where status = 'pending'),
    'promotionRequests', (select count(*) from public.promotion_requests where status = 'pending'),
    'activePromotions', (select count(*) from public.promotion_orders where status = 'active' and ends_at > now()),
    'paymentRecords', (select count(*) from public.payment_transactions),
    'confirmedPayments', (select count(*) from public.payment_transactions where status in ('succeeded', 'partially_refunded')),
    'paymentEnvironment', (select environment from public.monetization_config where id = 1),
    'recentActivity', coalesce((
      select jsonb_agg(recent.payload order by recent.created_at desc)
      from (
        select * from (
          select p.created_at, jsonb_build_object('kind', 'user', 'label', 'New user profile', 'entityId', p.id, 'createdAt', p.created_at) as payload from public.profiles p
          union all
          select v.created_at, jsonb_build_object('kind', 'video', 'label', 'Creator video', 'entityId', v.id, 'createdAt', v.created_at) from public.creator_videos v
          union all
          select l.created_at, jsonb_build_object('kind', 'listing', 'label', 'Bizz listing', 'entityId', l.id, 'createdAt', l.created_at) from public.listings l
          union all
          select i.created_at, jsonb_build_object('kind', 'idea', 'label', 'Validation idea', 'entityId', i.id, 'createdAt', i.created_at) from public.ideas i
          union all
          select r.created_at, jsonb_build_object('kind', 'verification', 'label', 'Verification application', 'entityId', r.id, 'createdAt', r.created_at) from public.creator_verification_requests r
        ) all_activity
        order by created_at desc
        limit 12
      ) recent
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.admin_platform_overview() from public;
grant execute on function public.admin_platform_overview() to authenticated;

notify pgrst, 'reload schema';

commit;
