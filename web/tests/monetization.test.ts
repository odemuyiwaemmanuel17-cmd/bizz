import { test } from "vitest";
import assert from "node:assert/strict";
import {
  eligibleCancellationSubscriptions,
  formatMinorAmount,
  isActiveSubscription,
  selectedCancellationSubscription,
  type CreatorSubscription,
} from "../src/lib/monetization";

test("formatMinorAmount preserves the supplied transaction currency", () => {
  assert.equal(formatMinorAmount(1250, "USD"), "$12.50");
  assert.match(formatMinorAmount(150000, "NGN"), /(?:NGN|₦).*1,500\.00/);
});

function subscriptionRow(overrides: Partial<CreatorSubscription> = {}): CreatorSubscription {
  return {
    id: "sub-1",
    planCode: "pro_monthly",
    status: "active",
    currentPeriodEnd: "2099-01-01T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    cancellable: true,
    createdAt: null,
    ...overrides,
  };
}

test("billing offers an active subscription and a cancellable past-due one", () => {
  const active = subscriptionRow({ id: "live" });
  const pastDue = subscriptionRow({ id: "due", status: "past_due" });
  // The server flags both cancellable so the owner can stop future charges...
  assert.deepEqual(eligibleCancellationSubscriptions([active, pastDue]), [active, pastDue]);
  // ...but a past-due row is never the current paid plan.
  assert.equal(isActiveSubscription(pastDue), false);
});

test("billing never offers a state that is not live or not server-approved", () => {
  for (const status of ["pending", "incomplete", "needs_reconciliation", "cancelled", "expired"]) {
    // Even a row wrongly flagged cancellable cannot enable the control.
    assert.deepEqual(eligibleCancellationSubscriptions([subscriptionRow({ status })]), []);
  }
  assert.deepEqual(eligibleCancellationSubscriptions([subscriptionRow({ cancellable: false })]), []);
  assert.deepEqual(eligibleCancellationSubscriptions([]), []);
});

test("a lone eligible subscription is manageable without a choice", () => {
  const only = subscriptionRow({ id: "only" });
  assert.equal(selectedCancellationSubscription([only], null), only);
  // An unreachable id is ignored: the lone row is the one that exists.
  assert.equal(selectedCancellationSubscription([only], "someone-elses-id"), only);
});

test("two active subscriptions are never reduced to the newest row", () => {
  const newer = subscriptionRow({ id: "newer", createdAt: "2026-02-01T00:00:00.000Z" });
  const older = subscriptionRow({ id: "older", createdAt: "2026-01-01T00:00:00.000Z" });
  // Server order puts the newest first; nothing may be selected from it.
  assert.equal(selectedCancellationSubscription([newer, older], null), null);
  assert.equal(selectedCancellationSubscription([newer, older], "older"), older);
  assert.equal(selectedCancellationSubscription([newer, older], "newer"), newer);
});

test("an active and a past-due subscription both require an explicit choice", () => {
  const active = subscriptionRow({ id: "active" });
  const pastDue = subscriptionRow({ id: "due", status: "past_due" });
  assert.equal(selectedCancellationSubscription([active, pastDue], null), null);
  assert.equal(selectedCancellationSubscription([active, pastDue], "due"), pastDue);
  assert.equal(selectedCancellationSubscription([active, pastDue], "active"), active);
});

test("a selection outside the eligible list is refused, not coerced", () => {
  const active = subscriptionRow({ id: "active" });
  const other = subscriptionRow({ id: "other" });
  const reconciliation = subscriptionRow({ id: "review", status: "needs_reconciliation" });
  const rows = [active, other, reconciliation];
  // A foreign id, an ineligible id and a blank selection all resolve to nothing.
  assert.equal(selectedCancellationSubscription(rows, "not-mine"), null);
  assert.equal(selectedCancellationSubscription(rows, "review"), null);
  assert.equal(selectedCancellationSubscription(rows, "  "), null);
  // Duplicate ids in the payload cannot create a silent default either.
  assert.equal(selectedCancellationSubscription([active, active], "active"), active);
});
