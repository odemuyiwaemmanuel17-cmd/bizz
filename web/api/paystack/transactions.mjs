import { adminClient, authenticatedUser, isCancellableSubscription, json, methodAllowed, sendError } from "../_paystack.mjs";

// `provider` and `provider_subscription_id` are read but never returned: they
// only decide whether the UI may offer the Paystack cancellation flow.
const SUBSCRIPTION_FIELDS = "id,plan_code,status,provider,provider_subscription_id,current_period_end,cancel_at_period_end,created_at";

/**
 * Defensive cap for the live-subscription list. A normal account has one live
 * row; anything near this is an anomaly, but the list must never silently drop
 * rows, so one extra row is fetched purely to detect truncation and the
 * response says so. 100 is well under PostgREST's own default row cap.
 */
const LIVE_SUBSCRIPTION_LIMIT = 100;

/**
 * Statuses that still represent a subscription Paystack can charge, so the
 * owner must be able to see and manage it. A superseded subscription
 * (cancellation_pending) belongs here: it was replaced locally, but nothing has
 * confirmed that its Paystack subscription is disabled, so it may still charge.
 * It never becomes the current plan and never grants access.
 */
const LIVE_SUBSCRIPTION_STATUSES = Object.freeze(["active", "past_due", "cancellation_pending"]);

function mapSubscription(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    planCode: String(row.plan_code),
    status: String(row.status),
    currentPeriodEnd: typeof row.current_period_end === "string" ? row.current_period_end : null,
    cancelAtPeriodEnd: row.cancel_at_period_end === true,
    cancellable: isCancellableSubscription(row),
    createdAt: typeof row.created_at === "string" ? row.created_at : null,
  };
}

export default async function handler(request, response) {
  if (!methodAllowed(request, response, "GET")) return;
  let client;
  try {
    client = adminClient();
    const user = await authenticatedUser(request, client);
    const expiry = await client.rpc("expire_due_creator_subscriptions");
    if (expiry.error) throw new Error(expiry.error.message);
    const nowIso = new Date().toISOString();
    const [transactions, effective, pending, latest, live] = await Promise.all([
      client.from("payment_transactions").select("id,transaction_kind,status,amount_cents,currency,platform_fee_cents,creator_net_cents,provider,provider_reference,created_at,paid_at,failure_reason,reconciliation_reason").or(`buyer_id.eq.${user.id},creator_id.eq.${user.id}`).order("created_at", { ascending: false }).limit(50),
      // The current plan may be `active` or a failed renewal (`past_due`) that
      // is still inside its paid-through period; a past-due row never counts
      // beyond that date, and an open-ended row only counts while active.
      // `active` sorts first so a confirmed plan wins when both rows qualify.
      client.from("creator_subscriptions").select(SUBSCRIPTION_FIELDS).eq("creator_id", user.id).in("status", ["active", "past_due"]).or(`and(status.eq.active,current_period_end.is.null),current_period_end.gt.${nowIso}`).order("status", { ascending: true }).order("created_at", { ascending: false }).limit(1).maybeSingle(),
      client.from("creator_subscriptions").select(SUBSCRIPTION_FIELDS).eq("creator_id", user.id).in("status", ["pending", "incomplete"]).order("created_at", { ascending: false }).limit(1).maybeSingle(),
      client.from("creator_subscriptions").select(SUBSCRIPTION_FIELDS).eq("creator_id", user.id).order("created_at", { ascending: false }).order("id", { ascending: false }).limit(1).maybeSingle(),
      // Every live row for this owner, newest first with
      // an id tiebreaker. Several live rows are returned so the owner can
      // choose one; the UI never picks the newest on their behalf. The
      // manage-link endpoint re-checks ownership and eligibility by id.
      //
      // One row beyond the cap is fetched: if it exists the response is marked
      // incomplete instead of quietly pretending the list is exhaustive.
      client.from("creator_subscriptions").select(SUBSCRIPTION_FIELDS).eq("creator_id", user.id).in("status", LIVE_SUBSCRIPTION_STATUSES).order("created_at", { ascending: false }).order("id", { ascending: false }).limit(LIVE_SUBSCRIPTION_LIMIT + 1),
    ]);
    for (const result of [transactions, effective, pending, latest, live]) {
      if (result.error) throw new Error(result.error.message);
    }
    const fetchedLiveRows = Array.isArray(live.data) ? live.data : [];
    const liveRows = fetchedLiveRows.slice(0, LIVE_SUBSCRIPTION_LIMIT);
    const liveSubscriptionsComplete = fetchedLiveRows.length <= LIVE_SUBSCRIPTION_LIMIT;
    return json(response, 200, {
      // Only a verified, unexpired, active subscription can be the current plan.
      subscription: mapSubscription(effective.data),
      // Live subscriptions the owner may manage: a past-due row is included so
      // its owner can stop further charges, and a live row without a Paystack
      // code is included (flagged not cancellable) so the UI can explain why.
      // Provider codes never leave the server.
      liveSubscriptions: liveRows.map(mapSubscription),
      // False when the account has more live rows than this response carries.
      liveSubscriptionsComplete,
      // Unconfirmed checkout attempts are reported separately, never as a plan.
      pendingCheckout: mapSubscription(pending.data),
      // Latest record gives the UI an explicit label for cancelled / expired /
      // past due / needs-reconciliation subscriptions.
      latestSubscription: mapSubscription(latest.data),
      transactions: (transactions.data ?? []).map((row) => ({
        id: row.id,
        transactionKind: row.transaction_kind,
        status: row.status,
        amountCents: row.amount_cents,
        currency: row.currency,
        platformFeeCents: row.platform_fee_cents,
        creatorNetCents: row.creator_net_cents,
        provider: row.provider,
        providerReference: row.provider_reference,
        createdAt: row.created_at,
        paidAt: row.paid_at,
        failureReason: row.failure_reason,
        reconciliationReason: row.reconciliation_reason,
      })),
    });
  } catch (error) {
    return sendError(response, error, "Payment history could not be loaded.");
  }
}
