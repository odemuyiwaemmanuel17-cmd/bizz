-- HustleHub Phase 19: a failed renewal stays manageable at Paystack.
-- Apply after phase18-subscription-cancellation-lifecycle-migration.sql.
--
-- WHY THIS MIGRATION EXISTS
-- Phase 14's expire_due_creator_subscriptions() expires ANY `active` or
-- `past_due` row whose current_period_end has passed. `past_due` is written by
-- charge.failed / invoice.payment_failed, and that branch does not move
-- current_period_end: the failed renewal leaves the row pointing at the period
-- that has just ended. Paystack reports the failure around the due date, so the
-- row is typically `past_due` with current_period_end already in the past, and
-- the next billing page load expired it.
--
-- Expired means "there is nothing left to cancel" in the code and the UI, so
-- the owner of a failed renewal could not reach Paystack to stop further
-- payment attempts at exactly the moment they needed to. That is the defect
-- this migration fixes.
--
-- WHAT CHANGES
--   1. expire_due_creator_subscriptions() no longer time-expires a `past_due`
--      row that still carries a Paystack subscription code. Such a row is ended
--      by the provider's own `subscription.disable` event (phase 18 still maps
--      that to `expired`). Expiry therefore means "the provider subscription is
--      gone", while the paid-through date alone decides entitlement.
--   2. has_monetization_entitlement() grants a `past_due` row only up to its
--      paid-through date. A failed renewal must not shorten a period that was
--      already paid for, and must never grant anything after that date. An
--      open-ended row is still trusted only while it is `active`.
--   3. process_paystack_event() ignores a failed-charge event whose own
--      provider timestamp predates the last verified payment, so a late,
--      retried or replayed failure cannot demote a subscription that has since
--      renewed successfully. When the event carries no parseable timestamp it
--      may only demote a row whose paid period is not still running, and the
--      ambiguity is recorded on the webhook event for review.
--   4. The refund branch of process_paystack_event() terminates a subscription
--      only when the refund fully reverses the charge that funded that same
--      subscription's CURRENT period. A partial refund, or a refund of a
--      superseded period, is recorded but ends nothing; a refund event that
--      carries no refund identifier is parked for reconciliation instead of
--      being written once per delivery.
--
-- WHAT DOES NOT CHANGE
--   * No table, column, index, constraint, policy, price, plan code, plan
--     record or grant signature changes. No historical status, provider code or
--     transaction is rewritten by this file itself.
--   * Webhook idempotency is unchanged: a duplicate is rejected on
--     (provider, provider_event_id) before any row is touched, and every
--     transition is additionally guarded by the state it expects.
--   * subscription.not_renew still only sets cancel_at_period_end (phase 18),
--     and subscription.disable is still the only local terminal transition.
--
-- COMPATIBILITY
--   * Phase 14: both functions are replaced with identical signatures and the
--     same execute grants; nothing else in that migration is altered.
--   * Phase 17: ownership, verification and reconciliation behaviour inside
--     process_paystack_event is preserved verbatim; only the failed-charge
--     guard is added.
--   * Phase 18: the cancellation lifecycle (not_renew / disable) is preserved
--     verbatim.
--   * Application mirrors that must stay in agreement with this file:
--     web/api/_paystack.mjs (isEntitled, isCancellableSubscription) and
--     web/src/lib/monetization.ts (hasPaidAccess).
--
-- ROLLBACK
--   Re-running phase18-... and then phase14-... restores the previous bodies,
--   and with them the "a failed renewal cannot be cancelled" defect. Nothing
--   else needs undoing.
--
-- This file was prepared but NOT executed. Applying it is a separate approval.

begin;

-- -------------------------------------------------------------------------
-- 1. Entitlement: paid-through access survives a failed renewal
-- -------------------------------------------------------------------------
create or replace function public.has_monetization_entitlement(p_user_id uuid, p_entitlement text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is distinct from p_user_id and not public.is_verification_admin() then
    raise exception 'You may only check your own monetization entitlements.';
  end if;
  return exists (
    select 1
    from public.creator_subscriptions s
    join public.monetization_plans p on p.code = s.plan_code
    where s.creator_id = p_user_id
      -- `past_due` is a failed NEXT renewal, not an unpaid current period, so
      -- it keeps access until the paid-through date. It never grants beyond it.
      and s.status in ('active', 'past_due')
      and (s.current_period_end is null or s.current_period_end > now())
      -- An open-ended row is only trusted while it is a confirmed active plan.
      and (s.status = 'active' or s.current_period_end is not null)
      and coalesce((p.entitlements ->> p_entitlement)::boolean, false)
  );
end;
$$;
revoke all on function public.has_monetization_entitlement(uuid, text) from public;
grant execute on function public.has_monetization_entitlement(uuid, text) to authenticated;

-- -------------------------------------------------------------------------
-- 2. Expiry: time alone never ends a provider subscription
-- -------------------------------------------------------------------------
create or replace function public.expire_due_creator_subscriptions()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  expired_count integer;
begin
  -- An `active` row past its paid-through date has no recorded failure and no
  -- provider code to manage, so expiring it is unchanged.
  --
  -- A `past_due` row WITH a Paystack subscription code is deliberately kept:
  -- the provider may still retry the charge, and the owner must be able to
  -- stop it. `subscription.disable` ends it; entitlement already stopped at
  -- current_period_end, so retaining the row grants nothing.
  update public.creator_subscriptions
  set status = 'expired', updated_at = now()
  where status in ('active', 'past_due')
    and current_period_end is not null
    and current_period_end <= now()
    and not (
      status = 'past_due'
      and provider = 'paystack'
      and nullif(trim(provider_subscription_id), '') is not null
    );
  get diagnostics expired_count = row_count;
  return expired_count;
end;
$$;
revoke all on function public.expire_due_creator_subscriptions() from public, anon, authenticated;
grant execute on function public.expire_due_creator_subscriptions() to service_role;

-- -------------------------------------------------------------------------
-- 3. Webhook: a stale failure cannot demote a paid subscription
-- -------------------------------------------------------------------------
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

    if transaction_row.status in ('succeeded', 'refunded') then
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

    update public.payment_transactions
    set status = 'succeeded',
        verification_status = 'verified',
        reconciliation_reason = null,
        verified_provider_plan_code = p_provider_plan_code,
        verified_amount_cents = p_amount_cents,
        verified_currency = upper(coalesce(p_currency, '')),
        verified_at = now(),
        paid_at = coalesce(nullif(p_payload #>> '{data,paid_at}', '')::timestamptz, now()),
        payment_channel = p_payload #>> '{data,channel}',
        provider_customer_code = coalesce(customer_code, provider_customer_code),
        provider_subscription_code = coalesce(subscription_code, provider_subscription_code),
        metadata = coalesce(metadata, '{}'::jsonb) || verified_plan,
        updated_at = now()
    where id = transaction_row.id and status = 'pending';

    if subscription_id is not null then
      plan_interval := subscription_row.billing_interval;

      -- Other unconfirmed attempts are superseded with an audit trail. A row
      -- awaiting reconciliation is left untouched for human review.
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
          superseded_at = null,
          superseded_by = null,
          superseded_reason = null,
          updated_at = now()
      where id = subscription_id;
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
      update public.creator_subscriptions
      set cancel_at_period_end = true, updated_at = now()
      where provider = 'paystack'
        and provider_subscription_id = subscription_code
        and status in ('active', 'past_due');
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

    update public.creator_subscriptions
    set status = 'expired', cancel_at_period_end = true, updated_at = now()
    where provider = 'paystack'
      and provider_subscription_id = subscription_code
      and status in ('active', 'past_due', 'cancelled');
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
      update public.payment_transactions set status = 'refunded', refunded_at = now(), updated_at = now() where id = transaction_row.id;

      -- A refund may only end the subscription its own refunded payment funded,
      -- and only when it fully reverses the charge for that subscription's
      -- CURRENT period. A partial refund leaves the plan alone, and a refund of
      -- an older period must not terminate a subscription whose newer payment
      -- is still what funds it. Rows awaiting review are never overwritten.
      subscription_id := nullif(transaction_row.metadata ->> 'subscription_id', '')::uuid;
      if subscription_id is not null
        and transaction_row.transaction_kind = 'subscription'
        and refund_amount >= transaction_row.amount_cents then
        update public.creator_subscriptions s
        set status = 'expired', cancel_at_period_end = true, updated_at = now()
        where s.id = subscription_id
          and s.status in ('active', 'past_due')
          and not exists (
            select 1
            from public.payment_transactions later
            where later.transaction_kind = 'subscription'
              and later.status in ('succeeded', 'refunded')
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

notify pgrst, 'reload schema';

commit;
