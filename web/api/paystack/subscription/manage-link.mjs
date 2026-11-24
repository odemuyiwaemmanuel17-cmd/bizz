import {
  adminClient,
  assertPaystackManageLink,
  authenticatedUser,
  CheckoutError,
  isCancellableSubscription,
  json,
  methodAllowed,
  paystackRequest,
  requestBody,
  sendError,
} from "../../_paystack.mjs";

/**
 * Columns needed to prove ownership and eligibility. The Paystack subscription
 * code never leaves the server.
 */
const SUBSCRIPTION_FIELDS = "id,creator_id,plan_code,status,provider,provider_subscription_id,current_period_end,cancel_at_period_end";

const NOT_CANCELLABLE_MESSAGES = Object.freeze({
  pending: "This checkout has not been confirmed by Paystack yet. Finish or abandon it from Plans & Billing first.",
  incomplete: "This checkout was never completed, so there is no subscription to cancel.",
  needs_reconciliation: "This subscription needs manual review before it can be changed.",
  cancelled: "This subscription has already been cancelled.",
  expired: "This subscription has already ended.",
});

/**
 * Explains why a loaded row is not cancellable. The reason must match the real
 * cause: a terminal subscription is not the same as a missing provider code,
 * and telling the user the wrong one sends them to support for no reason.
 */
function explain(row) {
  if (row.status === "pending" || row.status === "incomplete" || row.status === "needs_reconciliation") {
    return NOT_CANCELLABLE_MESSAGES[row.status];
  }
  if (row.status === "cancelled" || row.status === "expired") {
    return NOT_CANCELLABLE_MESSAGES[row.status];
  }
  if (row.provider !== "paystack") {
    return "This subscription is not managed by Paystack, so it cannot be cancelled here.";
  }
  if (typeof row.provider_subscription_id !== "string" || row.provider_subscription_id.trim().length === 0) {
    return "This subscription has no Paystack subscription code, so it cannot be managed on Paystack.";
  }
  // A lapsed paid period is not a reason to refuse: after a failed renewal the
  // provider may still retry the charge, so the owner must still reach it. Only
  // a terminal row (cancelled/expired) or an unlinked row stops us, and those
  // are explained above. A superseded row (cancellation_pending) is live at the
  // provider and therefore reachable, which is the whole point of that state.
  return "This subscription cannot be cancelled from HustleHub.";
}

/**
 * Statuses that can still represent a live provider subscription. A superseded
 * subscription is included: it was replaced locally, but until Paystack sends
 * subscription.disable it can still charge, so its owner must still reach it.
 */
const LIVE_SUBSCRIPTION_STATUSES = Object.freeze(["active", "past_due", "cancellation_pending"]);

/**
 * Loads one subscription strictly by the authenticated user's id. A code, an
 * owner id, or an email supplied by the browser is never used for ownership.
 */
async function loadRequestedSubscription(client, userId, requestedId) {
  const result = await client
    .from("creator_subscriptions")
    .select(SUBSCRIPTION_FIELDS)
    .eq("id", requestedId)
    .eq("creator_id", userId)
    .maybeSingle();
  if (result.error) throw result.error;
  return result.data ?? null;
}

/**
 * Every live row for the owner, newest first with an id tiebreaker so the
 * order is total even when two rows share a created_at. The endpoint never
 * manages "whatever the database returned first".
 */
async function loadLiveSubscriptions(client, userId) {
  const result = await client
    .from("creator_subscriptions")
    .select(SUBSCRIPTION_FIELDS)
    .eq("creator_id", userId)
    .in("status", LIVE_SUBSCRIPTION_STATUSES)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false });
  if (result.error) throw result.error;
  return Array.isArray(result.data) ? result.data : [];
}

/** Deterministic fallback: the newest row of any status, used only to explain. */
async function loadLatestSubscription(client, userId) {
  const result = await client
    .from("creator_subscriptions")
    .select(SUBSCRIPTION_FIELDS)
    .eq("creator_id", userId)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (result.error) throw result.error;
  return result.data ?? null;
}

/**
 * Resolves the subscription a request may manage.
 *
 * An explicit id is always honoured only after the same ownership and
 * eligibility checks as an implicit one. Without an id, exactly one eligible
 * live Paystack subscription is managed; several eligible rows are refused so
 * the account owner chooses, and none is explained with the real reason.
 */
async function resolveSubscription(client, userId, requestedId) {
  if (requestedId !== null) {
    const subscription = await loadRequestedSubscription(client, userId, requestedId);
    // Another account's subscription is indistinguishable from a missing one.
    if (subscription === null) return { subscription: null, status: 404 };
    if (!isCancellableSubscription(subscription)) return { subscription, status: 409, reason: explain(subscription) };
    return { subscription, status: 200 };
  }

  const live = await loadLiveSubscriptions(client, userId);
  const eligible = live.filter((row) => isCancellableSubscription(row));
  if (eligible.length > 1) {
    return {
      subscription: null,
      status: 409,
      code: "subscription_selection_required",
      reason: `This account has ${eligible.length} live subscriptions. Choose the subscription you want to manage; HustleHub will not change an arbitrary one.`,
    };
  }
  if (eligible.length === 1) return { subscription: eligible[0], status: 200 };

  // Nothing manageable: explain the most relevant live row, else the newest row.
  const row = live[0] ?? (await loadLatestSubscription(client, userId));
  if (row === null) return { subscription: null, status: 404 };
  return { subscription: row, status: 409, reason: explain(row) };
}

export default async function handler(request, response) {
  if (!methodAllowed(request, response)) return;
  let client;
  try {
    client = adminClient();
    const user = await authenticatedUser(request, client);
    const body = requestBody(request);

    const rawId = body.subscriptionId;
    if (rawId !== undefined && rawId !== null && typeof rawId !== "string") {
      throw new CheckoutError("A subscription identifier must be a string.", 400, "invalid_subscription_id");
    }
    const requestedId = typeof rawId === "string" && rawId.trim().length > 0 ? rawId.trim() : null;

    const resolved = await resolveSubscription(client, user.id, requestedId);
    if (resolved.status === 404) {
      throw new CheckoutError("No cancellable subscription was found for this account.", 404, "subscription_not_found");
    }
    if (resolved.status === 409) {
      throw new CheckoutError(resolved.reason, 409, resolved.code ?? "subscription_not_cancellable");
    }
    const subscription = resolved.subscription;

    const code = subscription.provider_subscription_id;
    let providerData;
    try {
      providerData = await paystackRequest(`/subscription/${encodeURIComponent(code)}/manage/link`, {
        method: "GET",
        timeoutMs: 10_000,
      });
    } catch (error) {
      if (error instanceof CheckoutError) throw error;
      // Provider details stay in the server log; the subscription is untouched.
      console.error("[paystack manage-link] provider request failed", { subscriptionId: subscription.id });
      throw new CheckoutError("Paystack could not be reached, so your subscription is unchanged. Please try again.", 502, "provider_error");
    }

    const managementUrl = assertPaystackManageLink(providerData?.link);
    const alreadyScheduledForCancellation = subscription.cancel_at_period_end === true;

    console.info("[paystack manage-link] hosted management link issued", {
      subscriptionId: subscription.id,
      status: subscription.status,
      alreadyScheduledForCancellation,
    });

    // Only the redirect URL and a boolean leave the server.
    return json(response, 200, { managementUrl, alreadyScheduledForCancellation });
  } catch (error) {
    return sendError(response, error, "Your subscription could not be opened in Paystack.");
  }
}
