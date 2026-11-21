import { test } from "vitest";
import assert from "node:assert/strict";
import { formatMinorAmount, isActiveSubscription, subscriptionCancellationTarget, type CreatorSubscription } from "../src/lib/monetization";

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

test("billing offers cancellation for an active subscription", () => {
  const row = subscriptionRow();
  assert.equal(subscriptionCancellationTarget(row, row), row);
  assert.equal(subscriptionCancellationTarget(row, null), row);
});

test("billing offers cancellation for a cancellable past-due subscription", () => {
  const pastDue = subscriptionRow({ status: "past_due" });
  // The server flags it cancellable so the owner can stop further charges...
  assert.equal(subscriptionCancellationTarget(null, pastDue), pastDue);
  // ...but a past-due row is never the current paid plan.
  assert.equal(isActiveSubscription(pastDue), false);
});

test("billing never offers cancellation for a state that is not live", () => {
  for (const status of ["pending", "incomplete", "needs_reconciliation", "cancelled", "expired"]) {
    // Even a server row wrongly flagged cancellable cannot enable the control.
    assert.equal(subscriptionCancellationTarget(subscriptionRow({ status, cancellable: true }), null), null);
  }
});

test("billing requires the server's cancellable decision", () => {
  assert.equal(subscriptionCancellationTarget(subscriptionRow({ cancellable: false }), null), null);
  assert.equal(subscriptionCancellationTarget(null, subscriptionRow({ cancellable: false })), null);
  assert.equal(subscriptionCancellationTarget(null, null), null);
});

test("the server-selected live row wins when the current plan is not cancellable", () => {
  const pastDue = subscriptionRow({ id: "due", status: "past_due" });
  // No cancellable active row: the past-due row is the target.
  assert.equal(subscriptionCancellationTarget(subscriptionRow({ cancellable: false }), pastDue), pastDue);
  // The row the server selected as manageable is the one managed here too,
  // rather than a second control for a different subscription.
  const active = subscriptionRow({ id: "live" });
  assert.equal(subscriptionCancellationTarget(active, pastDue), pastDue);
  // A row the server did not flag cancellable cannot override the active plan.
  assert.equal(subscriptionCancellationTarget(active, subscriptionRow({ status: "past_due", cancellable: false })), active);
});
