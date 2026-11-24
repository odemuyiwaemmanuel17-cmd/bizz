import { test } from "vitest";
import assert from "node:assert/strict";
import {
  cancellationSelection,
  eligibleCancellationSubscriptions,
  formatMinorAmount,
  hasPaidAccess,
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
  // The server flags both cancellable so the owner can stop future charges,
  // and a failed renewal keeps the period it has already paid for.
  assert.deepEqual(eligibleCancellationSubscriptions([active, pastDue]), [active, pastDue]);
  assert.equal(hasPaidAccess(pastDue), true);
});

test("a failed renewal grants access only inside the paid-through period", () => {
  const now = Date.parse("2026-05-01T00:00:00.000Z");
  const pastDueAccess = (iso: string | null) => hasPaidAccess(subscriptionRow({ status: "past_due", currentPeriodEnd: iso }), now);
  assert.equal(pastDueAccess("2026-05-02T00:00:00.000Z"), true);
  // Exactly at the paid-through instant the period is over.
  assert.equal(pastDueAccess("2026-05-01T00:00:00.000Z"), false);
  assert.equal(pastDueAccess("2026-04-30T00:00:00.000Z"), false);
  // An open-ended failed renewal must never grant access indefinitely.
  assert.equal(pastDueAccess(null), false);
  // A cancellation scheduled for the period end does not shorten it.
  assert.equal(hasPaidAccess(subscriptionRow({ status: "past_due", cancelAtPeriodEnd: true, currentPeriodEnd: "2026-05-02T00:00:00.000Z" }), now), true);
  // Active plans keep the existing open-ended behaviour.
  assert.equal(hasPaidAccess(subscriptionRow({ status: "active", currentPeriodEnd: null }), now), true);
});

test("a superseded subscription is offered so its charges can still be stopped", () => {
  const superseded = subscriptionRow({ id: "old", status: "cancellation_pending" });
  // Regression guard: an upgrade marked the old row 'cancelled', which removed
  // the only route to stop a Paystack subscription that was still charging.
  assert.deepEqual(eligibleCancellationSubscriptions([superseded]), [superseded]);
  // It still grants nothing: the owner already pays for the plan that replaced it.
  assert.equal(hasPaidAccess(superseded), false);
  assert.equal(hasPaidAccess(subscriptionRow({ status: "cancellation_pending", currentPeriodEnd: "2099-01-01T00:00:00.000Z" })), false);
  // A row the server could not flag stays unofferable.
  assert.deepEqual(eligibleCancellationSubscriptions([{ ...superseded, cancellable: false }]), []);
});

test("billing never offers a state that is not live or not server-approved", () => {
  for (const status of ["pending", "incomplete", "needs_reconciliation", "cancelled", "expired"]) {
    // Even a row wrongly flagged cancellable cannot enable the control.
    assert.deepEqual(eligibleCancellationSubscriptions([subscriptionRow({ status })]), []);
  }
  assert.deepEqual(eligibleCancellationSubscriptions([subscriptionRow({ cancellable: false })]), []);
  assert.deepEqual(eligibleCancellationSubscriptions([]), []);
});

test("a lone eligible subscription in a complete list needs no choice", () => {
  const only = subscriptionRow({ id: "only" });
  const selection = cancellationSelection([only], null);
  assert.deepEqual(selection.eligible, [only]);
  assert.equal(selection.requiresSelection, false);
  assert.equal(selection.target, only);
});

test("a truncated list never treats its one visible row as the only one", () => {
  const only = subscriptionRow({ id: "only" });
  const selection = cancellationSelection([only], null, false);
  // More live rows may exist beyond the response, so nothing is selected.
  assert.equal(selection.requiresSelection, true);
  assert.equal(selection.target, null);
  // The owner can still choose the row that was returned.
  assert.equal(cancellationSelection([only], "only", false).target, only);
});

test("two active subscriptions are never reduced to the newest row", () => {
  const newer = subscriptionRow({ id: "newer", createdAt: "2026-02-01T00:00:00.000Z" });
  const older = subscriptionRow({ id: "older", createdAt: "2026-01-01T00:00:00.000Z" });
  // Server order puts the newest first; nothing may be selected from it.
  const selection = cancellationSelection([newer, older], null);
  assert.equal(selection.requiresSelection, true);
  assert.equal(selection.target, null);
  assert.equal(cancellationSelection([newer, older], "older").target, older);
  assert.equal(cancellationSelection([newer, older], "newer").target, newer);
});

test("an active and a past-due subscription both require an explicit choice", () => {
  const active = subscriptionRow({ id: "active" });
  const pastDue = subscriptionRow({ id: "due", status: "past_due" });
  assert.equal(cancellationSelection([active, pastDue], null).target, null);
  assert.equal(cancellationSelection([active, pastDue], "due").target, pastDue);
  assert.equal(cancellationSelection([active, pastDue], "active").target, active);
});

test("a selection outside the eligible list is refused, not coerced", () => {
  const active = subscriptionRow({ id: "active" });
  const other = subscriptionRow({ id: "other" });
  const reconciliation = subscriptionRow({ id: "review", status: "needs_reconciliation" });
  const rows = [active, other, reconciliation];
  // A foreign id, an ineligible id and a blank selection all resolve to nothing.
  assert.equal(cancellationSelection(rows, "not-mine").target, null);
  assert.equal(cancellationSelection(rows, "review").target, null);
  assert.equal(cancellationSelection(rows, "  ").target, null);
  // Duplicate ids in the payload cannot create a silent default either.
  assert.equal(cancellationSelection([active, active], "active").target, active);
});
