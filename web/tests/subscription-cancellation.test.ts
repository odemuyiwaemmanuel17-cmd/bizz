import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { assertPaystackManageLink, ingestWebhook, isCancellableSubscription } from "../api/_paystack.mjs";

function subscription(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "11111111-1111-1111-1111-111111111111",
    plan_code: "pro_monthly",
    status: "active",
    provider: "paystack",
    provider_subscription_id: "SUB_test_code",
    current_period_end: "2099-06-01T00:00:00.000Z",
    cancel_at_period_end: false,
    ...overrides,
  };
}

describe("isCancellableSubscription", () => {
  test("accepts an active Paystack subscription", () => {
    expect(isCancellableSubscription(subscription())).toBe(true);
    expect(isCancellableSubscription(subscription({ cancel_at_period_end: true }))).toBe(true);
  });

  test("accepts a past-due subscription so the user can stop further charges", () => {
    expect(isCancellableSubscription(subscription({ status: "past_due" }))).toBe(true);
  });

  test("still manages a failed renewal after the paid-through date", () => {
    // Regression guard: time-based expiry used to make this row unmanageable,
    // so the owner of a failed renewal could not stop Paystack retrying it.
    expect(isCancellableSubscription(subscription({ status: "past_due", current_period_end: "2026-04-01T00:00:00.000Z" }))).toBe(true);
    expect(isCancellableSubscription(subscription({ status: "active", current_period_end: "2026-04-01T00:00:00.000Z" }))).toBe(true);
    expect(isCancellableSubscription(subscription({ status: "past_due", current_period_end: "not-a-date" }))).toBe(true);
  });

  test("rejects every state that is not a live provider subscription", () => {
    for (const status of ["pending", "incomplete", "needs_reconciliation", "cancelled", "expired"]) {
      expect(isCancellableSubscription(subscription({ status }))).toBe(false);
    }
  });

  test("rejects subscriptions without a real Paystack subscription code", () => {
    expect(isCancellableSubscription(subscription({ provider: null }))).toBe(false);
    expect(isCancellableSubscription(subscription({ provider: "stripe" }))).toBe(false);
    expect(isCancellableSubscription(subscription({ provider_subscription_id: null }))).toBe(false);
    expect(isCancellableSubscription(subscription({ provider_subscription_id: "   " }))).toBe(false);
  });

  test("accepts an open-ended paid subscription", () => {
    expect(isCancellableSubscription(subscription({ current_period_end: null }))).toBe(true);
    expect(isCancellableSubscription(subscription({ current_period_end: undefined }))).toBe(true);
  });

  test("rejects missing rows", () => {
    expect(isCancellableSubscription(null)).toBe(false);
    expect(isCancellableSubscription(undefined)).toBe(false);
  });
});

describe("assertPaystackManageLink", () => {
  test("accepts https links on Paystack's own domains", () => {
    expect(assertPaystackManageLink("https://paystack.com/manage/abc")).toContain("paystack.com/manage/abc");
    expect(assertPaystackManageLink("https://dashboard.paystack.com/#/subscription/abc")).toContain("dashboard.paystack.com");
    expect(assertPaystackManageLink("  https://checkout.paystack.com/xyz  ")).toContain("checkout.paystack.com");
  });

  test("rejects non-https, lookalike hosts and non-URL values", () => {
    for (const bad of [
      "http://paystack.com/manage/abc",
      "https://paystack.com.evil.example/manage/abc",
      "https://evil.example/?next=https://paystack.com",
      "javascript:alert(1)",
      "//paystack.com/manage/abc",
      "paystack.com/manage/abc",
      "",
      null,
      undefined,
      42,
    ]) {
      expect(() => assertPaystackManageLink(bad)).toThrow();
    }
  });

  test("rejects credentials and non-standard ports on an otherwise valid host", () => {
    expect(() => assertPaystackManageLink("https://user:secret@paystack.com/manage/abc")).toThrow();
    expect(() => assertPaystackManageLink("https://paystack.com:8443/manage/abc")).toThrow();
    expect(assertPaystackManageLink("https://paystack.com:443/manage/abc")).toContain("paystack.com/manage/abc");
  });

  test("rejects a missing provider link", () => {
    expect(() => assertPaystackManageLink(undefined)).toThrow(/management link/i);
  });
});

/* ------------------------------------------------------------------ */
/* POST /api/paystack/subscription/manage-link                         */
/* ------------------------------------------------------------------ */

const db = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  user: { id: "user-a" } as { id: string },
  authError: null as Error | null,
  provider: null as unknown,
  providerError: null as Error | null,
  providerCalls: 0,
  queries: [] as Array<{
    table: string;
    filters: Record<string, unknown>;
    orders: Array<{ column: string; ascending: boolean }>;
  }>,
}));

vi.mock("../api/_paystack.mjs", async (importOriginal) => {
  const original = await importOriginal<typeof import("../api/_paystack.mjs")>();
  return {
    ...original,
    adminClient: () => ({
      from(table: string) {
        const filters: Record<string, unknown> = {};
        const orders: Array<{ column: string; ascending: boolean }> = [];
        db.queries.push({ table, filters, orders });
        // Mirrors PostgREST: filter, then order by every requested column.
        const matches = () => db.rows
          .filter((row) => Object.entries(filters).every(([key, value]) => (Array.isArray(value) ? value.includes(row[key]) : row[key] === value)))
          .sort((a, b) => {
            for (const { column, ascending } of orders) {
              const left = String(a[column] ?? "");
              const right = String(b[column] ?? "");
              if (left === right) continue;
              return (left < right ? -1 : 1) * (ascending ? 1 : -1);
            }
            return 0;
          });
        const chain = {
          select: () => chain,
          eq: (column: string, value: unknown) => {
            filters[column] = value;
            return chain;
          },
          in: (column: string, values: unknown[]) => {
            filters[column] = values;
            return chain;
          },
          order: (column: string, options?: { ascending?: boolean }) => {
            orders.push({ column, ascending: options?.ascending !== false });
            return chain;
          },
          limit: () => chain,
          maybeSingle: async () => ({ data: matches()[0] ?? null, error: null }),
          then: (resolve: (value: unknown) => unknown) => resolve({ data: matches(), error: null }),
        };
        return chain;
      },
    }),
    authenticatedUser: async () => {
      if (db.authError !== null) throw db.authError;
      return db.user;
    },
    paystackRequest: async () => {
      db.providerCalls += 1;
      if (db.providerError !== null) throw db.providerError;
      return db.provider;
    },
  };
});

const { default: manageLinkHandler } = await import("../api/paystack/subscription/manage-link.mjs");
const { CheckoutError } = await import("../api/_paystack.mjs");

interface StubResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
  setHeader: (name: string, value: string) => StubResponse;
  status: (code: number) => StubResponse;
  send: (body: string) => StubResponse;
}

function response(): StubResponse {
  const res: StubResponse = {
    statusCode: 0,
    headers: {},
    body: null,
    setHeader(name, value) {
      res.headers[name] = value;
      return res;
    },
    status(code) {
      res.statusCode = code;
      return res;
    },
    send(body) {
      res.body = JSON.parse(body) as Record<string, unknown>;
      return res;
    },
  };
  return res;
}

async function callManageLink(options: { method?: string; body?: unknown; token?: boolean } = {}): Promise<StubResponse> {
  const res = response();
  const request = {
    method: options.method ?? "POST",
    headers: options.token === false ? {} : { authorization: "Bearer valid-access-token" },
    body: options.body ?? {},
  };
  await manageLinkHandler(request as never, res as never);
  return res;
}

beforeEach(() => {
  db.rows = [];
  db.user = { id: "user-a" };
  db.authError = null;
  db.provider = { link: "https://paystack.com/manage/abc" };
  db.providerError = null;
  db.providerCalls = 0;
  db.queries = [];
});

describe("POST /api/paystack/subscription/manage-link", () => {
  test("requires authentication and never calls Paystack without a session", async () => {
    db.authError = new CheckoutError("Authentication is required.", 401, "authentication_required");
    const res = await callManageLink({ token: false });
    expect(res.statusCode).toBe(401);
    expect(res.body?.code).toBe("authentication_required");
    expect(db.providerCalls).toBe(0);
  });

  test("scopes the lookup to the authenticated owner even when another id is supplied", async () => {
    db.rows = [subscription({ id: "someone-elses-id", creator_id: "user-b" })];
    const res = await callManageLink({ body: { subscriptionId: "someone-elses-id" } });
    // Another account's subscription is indistinguishable from a missing one.
    expect(res.statusCode).toBe(404);
    expect(res.body?.code).toBe("subscription_not_found");
    expect(db.queries[0]?.filters).toMatchObject({ id: "someone-elses-id", creator_id: "user-a" });
    expect(db.providerCalls).toBe(0);
  });

  test("refuses a subscription without a Paystack subscription code", async () => {
    db.rows = [subscription({ creator_id: "user-a", provider_subscription_id: null })];
    const res = await callManageLink();
    expect(res.statusCode).toBe(409);
    expect(res.body?.code).toBe("subscription_not_cancellable");
    expect(String(res.body?.error)).toMatch(/no Paystack subscription code/i);
    expect(db.providerCalls).toBe(0);
  });

  test("protects reconciliation-required and unconfirmed subscriptions", async () => {
    for (const status of ["needs_reconciliation", "pending", "incomplete", "cancelled", "expired"]) {
      db.rows = [subscription({ creator_id: "user-a", status })];
      // Named explicitly: the default lookup only considers active/past_due.
      const res = await callManageLink({ body: { subscriptionId: "11111111-1111-1111-1111-111111111111" } });
      expect(res.statusCode).toBe(409);
      expect(res.body?.code).toBe("subscription_not_cancellable");
      expect(db.providerCalls).toBe(0);
    }
  });

  test("opens Paystack for a failed renewal whose paid period already ended", async () => {
    db.rows = [subscription({ creator_id: "user-a", status: "past_due", current_period_end: "2020-01-01T00:00:00.000Z" })];
    const res = await callManageLink();
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ managementUrl: "https://paystack.com/manage/abc", alreadyScheduledForCancellation: false });
    expect(db.providerCalls).toBe(1);
  });

  test("reports a Paystack failure without marking anything cancelled", async () => {
    db.rows = [subscription({ creator_id: "user-a" })];
    db.providerError = new Error("Paystack request failed (500).");
    const res = await callManageLink();
    expect(res.statusCode).toBe(502);
    expect(res.body?.code).toBe("provider_error");
    expect(String(res.body?.error)).toMatch(/unchanged/i);
  });

  test("rejects an unexpected management URL instead of redirecting to it", async () => {
    db.rows = [subscription({ creator_id: "user-a" })];
    for (const link of ["https://evil.example/manage/abc", "http://paystack.com/manage/abc", null, 42]) {
      db.provider = { link };
      const res = await callManageLink();
      expect(res.statusCode).toBe(502);
      expect(res.body?.code).toBe("invalid_provider_response");
    }
  });

  test("returns only the redirect URL and the renewal flag for a successful request", async () => {
    db.rows = [subscription({ creator_id: "user-a", cancel_at_period_end: true })];
    const res = await callManageLink({ body: { subscriptionId: "11111111-1111-1111-1111-111111111111" } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ managementUrl: "https://paystack.com/manage/abc", alreadyScheduledForCancellation: true });
    expect(JSON.stringify(res.body)).not.toContain("SUB_test_code");
    expect(db.providerCalls).toBe(1);
  });

  test("manages an explicitly selected past-due subscription", async () => {
    db.rows = [subscription({ creator_id: "user-a", status: "past_due" })];
    const res = await callManageLink({ body: { subscriptionId: "11111111-1111-1111-1111-111111111111" } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ managementUrl: "https://paystack.com/manage/abc", alreadyScheduledForCancellation: false });
    expect(db.providerCalls).toBe(1);
  });

  test("manages a lone past-due subscription without an explicit id", async () => {
    db.rows = [subscription({ creator_id: "user-a", status: "past_due", cancel_at_period_end: true })];
    const res = await callManageLink();
    expect(res.statusCode).toBe(200);
    expect(res.body?.alreadyScheduledForCancellation).toBe(true);
  });

  test("explains a subscription the provider has already ended", async () => {
    db.rows = [subscription({ creator_id: "user-a", status: "expired", current_period_end: "2020-01-01T00:00:00.000Z" })];
    const res = await callManageLink({ body: { subscriptionId: "11111111-1111-1111-1111-111111111111" } });
    expect(res.statusCode).toBe(409);
    expect(res.body?.code).toBe("subscription_not_cancellable");
    expect(String(res.body?.error)).toMatch(/already ended/i);
    expect(db.providerCalls).toBe(0);
  });

  test("refuses to guess between two live subscriptions and requires selection", async () => {
    db.rows = [
      subscription({ id: "older", creator_id: "user-a", created_at: "2026-01-01T00:00:00.000Z" }),
      subscription({ id: "newer", creator_id: "user-a", provider_subscription_id: "SUB_second", created_at: "2026-02-01T00:00:00.000Z" }),
    ];
    const res = await callManageLink();
    expect(res.statusCode).toBe(409);
    expect(res.body?.code).toBe("subscription_selection_required");
    expect(String(res.body?.error)).toMatch(/2 live subscriptions/i);
    expect(db.providerCalls).toBe(0);
  });

  test("an active and a past-due subscription are also ambiguous", async () => {
    db.rows = [
      subscription({ id: "active", creator_id: "user-a", created_at: "2026-01-01T00:00:00.000Z" }),
      subscription({ id: "due", creator_id: "user-a", status: "past_due", created_at: "2026-02-01T00:00:00.000Z" }),
    ];
    const res = await callManageLink();
    expect(res.statusCode).toBe(409);
    expect(res.body?.code).toBe("subscription_selection_required");
    expect(db.providerCalls).toBe(0);
  });

  test("an explicit id still resolves an ambiguous account, for that row only", async () => {
    db.rows = [
      subscription({ id: "older", creator_id: "user-a", created_at: "2026-01-01T00:00:00.000Z" }),
      subscription({ id: "newer", creator_id: "user-a", provider_subscription_id: "SUB_second", created_at: "2026-02-01T00:00:00.000Z" }),
    ];
    const res = await callManageLink({ body: { subscriptionId: "older" } });
    expect(res.statusCode).toBe(200);
    expect(db.providerCalls).toBe(1);
    expect(db.queries[0]?.filters).toMatchObject({ id: "older", creator_id: "user-a" });
  });

  test("one live subscription is managed even when lapsed or unverified rows also exist", async () => {
    const noise = [
      subscription({ id: "expired", creator_id: "user-a", status: "expired", created_at: "2026-03-01T00:00:00.000Z" }),
      subscription({ id: "pending", creator_id: "user-a", status: "pending", created_at: "2026-03-02T00:00:00.000Z" }),
      subscription({ id: "review", creator_id: "user-a", status: "needs_reconciliation", created_at: "2026-03-03T00:00:00.000Z" }),
    ];
    for (const extra of noise) {
      db.rows = [subscription({ id: "live", creator_id: "user-a", created_at: "2026-01-01T00:00:00.000Z" }), extra];
      db.providerCalls = 0;
      const res = await callManageLink();
      expect(res.statusCode).toBe(200);
      // A superseded row is live at the provider until it is confirmed disabled,
      // so it is part of the set the owner may choose from.
      expect(db.queries[0]?.filters).toMatchObject({ creator_id: "user-a", status: ["active", "past_due", "cancellation_pending"] });
      expect(db.providerCalls).toBe(1);
    }
  });

  test("explains the only record when it is not manageable", async () => {
    db.rows = [subscription({ creator_id: "user-a", status: "needs_reconciliation", provider: null })];
    const res = await callManageLink();
    expect(res.statusCode).toBe(409);
    expect(res.body?.code).toBe("subscription_not_cancellable");
    expect(String(res.body?.error)).toMatch(/manual review/i);
    expect(db.providerCalls).toBe(0);
  });

  test("a paid period with no provider code is explained, not treated as ambiguous", async () => {
    db.rows = [subscription({ creator_id: "user-a", provider_subscription_id: "" })];
    const res = await callManageLink();
    expect(res.statusCode).toBe(409);
    expect(String(res.body?.error)).toMatch(/no Paystack subscription code/i);
  });

  test("returns 404 when the account has no subscription rows at all", async () => {
    const res = await callManageLink();
    expect(res.statusCode).toBe(404);
    expect(res.body?.code).toBe("subscription_not_found");
    expect(db.providerCalls).toBe(0);
  });

  test("orders live rows deterministically, never relying on storage order", async () => {
    db.rows = [subscription({ creator_id: "user-a" })];
    await callManageLink();
    const liveQuery = db.queries[0];
    expect(liveQuery?.orders).toEqual([
      { column: "created_at", ascending: false },
      { column: "id", ascending: false },
    ]);
  });

  test("rejects unsupported methods and malformed subscription identifiers", async () => {
    expect((await callManageLink({ method: "GET" })).statusCode).toBe(405);
    db.rows = [subscription({ creator_id: "user-a" })];
    expect((await callManageLink({ body: { subscriptionId: 42 } })).statusCode).toBe(400);
    expect(db.providerCalls).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Webhook ingest: signature, retries and event identity               */
/* ------------------------------------------------------------------ */

const webhookSecret = "sk_test_webhook_unit_secret";

function signed(event: Record<string, unknown>): { rawBody: Buffer; signature: string } {
  const rawBody = Buffer.from(JSON.stringify(event));
  return { rawBody, signature: createHmac("sha512", webhookSecret).update(rawBody).digest("hex") };
}

describe("Paystack webhook ingest", () => {
  const notRenewEvent = {
    event: "subscription.not_renew",
    data: { id: 90210, subscription_code: "SUB_test_code", status: "non-renewing", customer: { customer_code: "CUS_1" } },
  };

  test("rejects an unsigned or foreign-signed payload before any database work", async () => {
    const { rawBody, signature } = signed(notRenewEvent);
    const rpc = vi.fn();
    expect((await ingestWebhook({ rawBody, signature: signature.replace(/.$/, (c) => (c === "0" ? "1" : "0")), secret: webhookSecret, rpc })).status).toBe("unauthorized");
    expect((await ingestWebhook({ rawBody, signature: "", secret: webhookSecret, rpc })).status).toBe("unauthorized");
    expect((await ingestWebhook({ rawBody, signature, secret: "sk_test_other_secret", rpc })).status).toBe("unauthorized");
    expect(rpc).not.toHaveBeenCalled();
  });

  test("a Paystack retry of the same event carries the same idempotency key", async () => {
    const { rawBody, signature } = signed(notRenewEvent);
    const calls: Array<Record<string, unknown>> = [];
    const rpc = async (args: Record<string, unknown>) => {
      calls.push(args);
      return calls.length === 1 ? { processed: true, renewal_disabled: true } : { duplicate: true };
    };
    expect((await ingestWebhook({ rawBody, signature, secret: webhookSecret, rpc })).status).toBe("processed");
    expect((await ingestWebhook({ rawBody, signature, secret: webhookSecret, rpc })).status).toBe("processed");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.p_event_id).toBe(calls[1]?.p_event_id);
    expect(calls[0]?.p_event_type).toBe("subscription.not_renew");
  });

  test("different lifecycle events for the same subscription stay distinct", async () => {
    const disabled = { event: "subscription.disable", data: { id: 90211, subscription_code: "SUB_test_code", status: "complete" } };
    const first = signed(notRenewEvent);
    const second = signed(disabled);
    const ids: unknown[] = [];
    const rpc = async (args: Record<string, unknown>) => {
      ids.push(args.p_event_id);
      return { processed: true };
    };
    await ingestWebhook({ ...first, secret: webhookSecret, rpc });
    await ingestWebhook({ ...second, secret: webhookSecret, rpc });
    expect(ids[0]).not.toBe(ids[1]);
  });

  test("surfaces a database failure as retryable instead of reporting success", async () => {
    const { rawBody, signature } = signed(notRenewEvent);
    const outcome = await ingestWebhook({ rawBody, signature, secret: webhookSecret, rpc: async () => { throw new Error("database unavailable"); } });
    expect(outcome.status).toBe("failed");
  });

  test("reports reconciliation events distinctly from processed ones", async () => {
    const { rawBody, signature } = signed(notRenewEvent);
    const outcome = await ingestWebhook({ rawBody, signature, secret: webhookSecret, rpc: async () => ({ reconciliation_required: true, reason: "subscription_not_active" }) });
    expect(outcome.status).toBe("needs_reconciliation");
  });
});

/* ------------------------------------------------------------------ */
/* Phase 18 lifecycle contract (static, no SQL is executed)            */
/* ------------------------------------------------------------------ */

const lifecycleSql = readFileSync(
  new URL("../../supabase/phase18-subscription-cancellation-lifecycle-migration.sql", import.meta.url),
  "utf8",
);

const entitlementSql = readFileSync(
  new URL("../../supabase/phase14-paystack-hardening-migration.sql", import.meta.url),
  "utf8",
);

function notRenewUpdate(): string {
  const start = lifecycleSql.indexOf("if p_event_type = 'subscription.not_renew' then");
  expect(start).toBeGreaterThan(-1);
  const end = lifecycleSql.indexOf("update public.payment_webhook_events", start);
  return lifecycleSql.slice(start, end);
}

function disableUpdate(): string {
  const start = lifecycleSql.indexOf("set status = 'expired', cancel_at_period_end = true");
  expect(start).toBeGreaterThan(-1);
  return lifecycleSql.slice(start, lifecycleSql.indexOf("get diagnostics affected = row_count;", start));
}

describe("phase18 cancellation lifecycle migration", () => {
  test("subscription.not_renew keeps the paid subscription active", () => {
    const update = notRenewUpdate();
    // Regression guard: the previous body mapped not_renew to 'cancelled',
    // which revoked access the user had already paid for.
    expect(lifecycleSql).not.toContain("'expired' else 'cancelled'");
    expect(lifecycleSql).not.toContain("status = next_status");
    expect(update).toContain("set cancel_at_period_end = true, updated_at = now()");
    expect(update).not.toMatch(/set status\s*=/);
    expect(update).toContain("and status in ('active', 'past_due')");
    expect(lifecycleSql).toContain("'renewal_disabled', true");
  });

  test("subscription.disable ends entitlement only for a real provider subscription", () => {
    const update = disableUpdate();
    expect(update).toContain("set status = 'expired', cancel_at_period_end = true");
    expect(update).toContain("and status in ('active', 'past_due', 'cancelled')");
    // Pending checkouts and reconciliation rows must never be overwritten.
    expect(update).not.toContain("needs_reconciliation");
    expect(update).not.toContain("'pending'");
    expect(lifecycleSql).not.toContain("and status <> 'expired'");
  });

  test("cancellation events for inactive or code-less subscriptions are ignored", () => {
    expect(lifecycleSql).toContain("'subscription_code_missing'");
    expect(lifecycleSql).toContain("'subscription_not_active'");
  });

  test("a duplicate event cannot reach a state transition", () => {
    const duplicateReturn = lifecycleSql.indexOf("jsonb_build_object('duplicate', true)");
    const firstMutation = lifecycleSql.indexOf("update public.creator_subscriptions");
    expect(duplicateReturn).toBeGreaterThan(-1);
    expect(lifecycleSql).toContain("on conflict (provider, provider_event_id) do nothing");
    expect(duplicateReturn).toBeLessThan(firstMutation);
  });

  test("paid access is preserved until the verified paid-through date", () => {
    // Entitlement requires an active, unexpired row (phase14), so a non-renewing
    // subscription keeps access, and expiry is the only thing that removes it.
    expect(entitlementSql).toContain("and s.status = 'active'");
    expect(entitlementSql).toContain("(s.current_period_end is null or s.current_period_end > now())");
    expect(entitlementSql).toContain("where status in ('active', 'past_due')");
    expect(entitlementSql).toContain("and current_period_end <= now();");
    // The cancellation branch itself never expires the row.
    expect(notRenewUpdate()).not.toContain("'expired'");
  });

  test("the migration is transactional and preserves the 8-argument signature", () => {
    expect(lifecycleSql).toContain("begin;");
    expect(lifecycleSql).toContain("commit;");
    expect(lifecycleSql).toContain("p_provider_plan_code text default null");
    expect(lifecycleSql).toContain("grant execute on function public.process_paystack_event(text, text, text, text, bigint, text, jsonb, text) to service_role;");
    // Only the function body changes: no schema churn in this migration.
    expect(lifecycleSql).not.toMatch(/alter table/i);
    expect(lifecycleSql).not.toMatch(/drop constraint/i);
    // Plans are joined for verification only; no plan, price or code is written.
    expect(lifecycleSql).not.toMatch(/(update|insert into|delete from) public\.monetization_plans/i);
  });
});

/* ------------------------------------------------------------------ */
/* Phase 19 past-due contract (static, no SQL is executed)             */
/* ------------------------------------------------------------------ */

const pastDueSql = readFileSync(
  new URL("../../supabase/phase19-past-due-cancellation-lifecycle-migration.sql", import.meta.url),
  "utf8",
);

function pastDueSection(startMarker: string, endMarker: string): string {
  const start = pastDueSql.indexOf(startMarker);
  expect(start).toBeGreaterThan(-1);
  const end = pastDueSql.indexOf(endMarker, start);
  expect(end).toBeGreaterThan(start);
  return pastDueSql.slice(start, end);
}

describe("phase19 past-due migration", () => {
  test("time-based expiry never ends a past-due provider subscription", () => {
    const expiry = pastDueSection(
      "create or replace function public.expire_due_creator_subscriptions()",
      "create or replace function public.process_paystack_event(",
    );
    // The regression: a failed renewal used to be expired on the next billing
    // page load, which made it impossible to stop at Paystack.
    expect(expiry).toContain("and not (");
    expect(expiry).toContain("status = 'past_due'");
    expect(expiry).toContain("provider = 'paystack'");
    expect(expiry).toContain("nullif(trim(provider_subscription_id), '') is not null");
    // Rows with nothing left to manage are still expired by time.
    expect(expiry).toMatch(/set status = 'expired', updated_at = now()/);
    expect(expiry).toContain("and current_period_end <= now()");
  });

  test("a failed renewal keeps paid access only until the paid-through date", () => {
    const entitlement = pastDueSection(
      "create or replace function public.has_monetization_entitlement",
      "revoke all on function public.has_monetization_entitlement",
    );
    expect(entitlement).toContain("and s.status in ('active', 'past_due')");
    expect(entitlement).toContain("and (s.current_period_end is null or s.current_period_end > now())");
    // An open-ended past-due row must never grant access indefinitely.
    expect(entitlement).toContain("and (s.status = 'active' or s.current_period_end is not null)");
    // Nothing is granted to review, pending or terminal rows.
    expect(entitlement).not.toContain("needs_reconciliation");
  });

  function failureSection(): string {
    return pastDueSection(
      "if p_event_type in ('invoice.payment_failed', 'charge.failed') then",
      "Subscription lifecycle: exact subscription code only",
    );
  }

  test("a delayed failure cannot demote a subscription that already renewed", () => {
    const failure = failureSection();
    // A dated failure is ordered against the last verified payment, so a slow,
    // retried or replayed delivery after charge.success changes nothing.
    expect(failure).toContain("nullif(p_payload #>> '{data,created_at}', '')::timestamptz");
    expect(failure).toContain("(failure_at is not null and (last_payment_at is null or last_payment_at <= failure_at))");
    // Every demotion still requires the exact provider code in an active state,
    // so a duplicate failure for an already past-due row is a no-op.
    expect(failure).toMatch(/and provider_subscription_id = subscription_code\s+and status = 'active'/);
    // The demotion never moves the paid period: a late failure cannot shorten,
    // extend or rewrite what the owner already paid for.
    expect(failure).not.toContain("current_period_end =");
  });

  test("a failure without a usable timestamp cannot revoke a running paid period", () => {
    const failure = failureSection();
    // Regression guard: an undated event used to demote unconditionally, so a
    // delayed failure with no data.created_at revoked paid access.
    expect(failure).toContain("failure_at is null");
    expect(failure).toContain("current_period_end is null or current_period_end <= now()");
    // The ambiguity is surfaced on the event for review instead of being silent.
    expect(failure).toContain("failure_timestamp_missing");
    expect(failure).toContain("get diagnostics affected = row_count;");
  });

  test("a missing, invalid or second-precision timestamp fails safe", () => {
    const failure = failureSection();
    // An invalid value raises inside the block and is treated as missing.
    expect(failure).toContain("begin");
    expect(failure).toContain("exception when others then");
    expect(failure).toContain("failure_at := null;");
    // A truncated provider timestamp compares as "not newer", which can only
    // keep an already-paid period, never revoke it.
    expect(failure).toContain("last_payment_at <= failure_at");
  });

  test("provider confirmation still ends the subscription and its management", () => {
    // subscription.disable remains the only terminal transition, and it covers
    // the past-due row that this migration deliberately keeps manageable.
    expect(pastDueSql).toContain("set status = 'expired', cancel_at_period_end = true");
    expect(pastDueSql).toContain("and status in ('active', 'past_due', 'cancelled')");
    // subscription.not_renew still only schedules the end of the period.
    expect(pastDueSql).toContain("set cancel_at_period_end = true, updated_at = now()");
  });

  test("duplicate deliveries are rejected before any row is touched", () => {
    const handler = pastDueSection(
      "create or replace function public.process_paystack_event(",
      "notify pgrst, 'reload schema';",
    );
    const duplicateReturn = handler.indexOf("jsonb_build_object('duplicate', true)");
    const firstMutation = handler.indexOf("update public.creator_subscriptions");
    expect(duplicateReturn).toBeGreaterThan(-1);
    expect(handler).toContain("on conflict (provider, provider_event_id) do nothing");
    expect(firstMutation).toBeGreaterThan(-1);
    expect(duplicateReturn).toBeLessThan(firstMutation);
  });

  test("plans, prices, grants and unrelated behaviour are untouched", () => {
    expect(pastDueSql).toContain("begin;");
    expect(pastDueSql).toContain("commit;");
    expect(pastDueSql).not.toMatch(/alter table/i);
    expect(pastDueSql).not.toMatch(/drop (policy|constraint|index)/i);
    expect(pastDueSql).not.toMatch(/(update|insert into|delete from) public\.monetization_plans/i);
    expect(pastDueSql).toContain("grant execute on function public.has_monetization_entitlement(uuid, text) to authenticated;");
    expect(pastDueSql).toContain("grant execute on function public.expire_due_creator_subscriptions() to service_role;");
    expect(pastDueSql).toContain("grant execute on function public.process_paystack_event(text, text, text, text, bigint, text, jsonb, text) to service_role;");
    expect(pastDueSql).toContain("p_provider_plan_code text default null");
  });
});

/* ------------------------------------------------------------------ */
/* Phase 19 refund scoping (static, no SQL is executed)                */
/* ------------------------------------------------------------------ */

function refundSection(): string {
  return pastDueSection(
    "if p_event_type like 'refund.%' then",
    "\n  update public.payment_webhook_events set status = 'ignored', processed_at = now() where id = event_row.id;\n  return jsonb_build_object('ignored', true);",
  );
}

describe("phase19 refund scoping", () => {
  test("a refund can only reach the subscription its own payment funded", () => {
    const refund = refundSection();
    // The refunded payment is resolved by provider reference and locked, so it
    // is always one specific local transaction.
    expect(refund).toContain("from public.payment_transactions");
    expect(refund).toContain("provider_reference = coalesce(p_reference, p_payload #>> '{data,transaction_reference}')");
    expect(refund).toContain("for update;");
    // The subscription is taken from that payment's server-written metadata...
    expect(refund).toContain("subscription_id := nullif(transaction_row.metadata ->> 'subscription_id', '')::uuid");
    // ...and the transition is by that exact id, never by owner, customer or code.
    expect(refund).toContain("where s.id = subscription_id");
    expect(refund).not.toContain("creator_id =");
    expect(refund).not.toContain("provider_customer_code");
  });

  test("a partial refund never terminates a subscription", () => {
    const refund = refundSection();
    expect(refund).toContain("refund_amount >= transaction_row.amount_cents");
    expect(refund).toContain("transaction_row.transaction_kind = 'subscription'");
    // The recorded-but-not-terminal outcome is written to the event.
    expect(refund).toContain("refund_recorded_only");
  });

  test("a refund of a superseded period cannot end a newer subscription", () => {
    const refund = refundSection();
    expect(refund).toContain("not exists (");
    expect(refund).toContain("later.metadata ->> 'subscription_id' = subscription_id::text");
    expect(refund).toContain("later.status in ('succeeded', 'refunded')");
    expect(refund).toContain("later.created_at > transaction_row.created_at");
  });

  test("a refund never grants access and never overwrites a reviewable state", () => {
    const refund = refundSection();
    expect(refund).not.toMatch(/set status = 'active'/);
    expect(refund).not.toMatch(/set status = 'past_due'/);
    expect(refund).toContain("and s.status in ('active', 'past_due')");
  });

  test("a refund without a refund identifier is parked for reconciliation", () => {
    const refund = refundSection();
    expect(refund).toContain("refund_id_missing");
    expect(refund).toContain("set status = 'needs_reconciliation'");
    // The guard must precede the write that would otherwise repeat per delivery.
    const guard = refund.indexOf("refund_id_missing");
    const insert = refund.indexOf("insert into public.payment_refunds");
    expect(insert).toBeGreaterThan(guard);
  });
});

/* ------------------------------------------------------------------ */
/* Phase 19 migration compatibility (static, no SQL is executed)       */
/* ------------------------------------------------------------------ */

describe("phase19 migration compatibility", () => {
  test("exactly the three expected functions are replaced", () => {
    const replaced = [...pastDueSql.matchAll(/create or replace function public\.(\w+)/g)].map((match) => match[1]).sort();
    expect(replaced).toEqual(["expire_due_creator_subscriptions", "has_monetization_entitlement", "process_paystack_event"]);
  });

  test("signatures, security settings and grants match phase 17 and 18", () => {
    // Phase 17 introduced (and phase 18 preserved) the 8-argument contract, so
    // the webhook, verify endpoint and PostgREST resolver are unaffected.
    expect(pastDueSql).toContain("p_provider_plan_code text default null");
    expect(pastDueSql).toContain("grant execute on function public.process_paystack_event(text, text, text, text, bigint, text, jsonb, text) to service_role;");
    expect(pastDueSql).toContain("revoke all on function public.process_paystack_event(text, text, text, text, bigint, text, jsonb, text) from public, anon, authenticated;");
    expect(pastDueSql).toContain("revoke all on function public.expire_due_creator_subscriptions() from public, anon, authenticated;");
    expect(pastDueSql).toContain("language plpgsql");
    expect(pastDueSql).toContain("security definer");
    expect(pastDueSql).toContain("set search_path = public");
  });

  test("the migration is transactional and safe to re-run", () => {
    expect(pastDueSql).toContain("begin;");
    expect(pastDueSql).toContain("commit;");
    expect(pastDueSql).toContain("notify pgrst, 'reload schema';");
    // Only create-or-replace bodies plus their grants, so a second run is a no-op.
    expect(pastDueSql).not.toMatch(/create table|alter table|create index|create policy|create trigger|drop function|drop table/i);
    expect(pastDueSql).not.toMatch(/(update|insert into|delete from) public\.(monetization_plans|monetization_config)/i);
  });
});

/* ------------------------------------------------------------------ */
/* Phase 20 superseded subscriptions, renewal flag and refund status   */
/* (static contract checks: no SQL is executed)                        */
/* ------------------------------------------------------------------ */

const supersededSql = readFileSync(
  new URL("../../supabase/phase20-superseded-subscription-refund-status-migration.sql", import.meta.url),
  "utf8",
);

function phase20Section(startMarker: string, endMarker: string): string {
  const start = supersededSql.indexOf(startMarker);
  expect(start).toBeGreaterThan(-1);
  const end = supersededSql.indexOf(endMarker, start);
  expect(end).toBeGreaterThan(start);
  return supersededSql.slice(start, end);
}

function supersedeSection(): string {
  return phase20Section(
    "-- A subscription replaced by this verified one is ended locally only when",
    "      update public.creator_subscriptions\n      set status = 'active',",
  );
}

function phase20ActivationSection(): string {
  return phase20Section(
    "      -- Did this payment fund a period BEYOND the one already paid for?",
    "    promotion_id := nullif(transaction_row.metadata ->> 'promotion_order_id', '')::uuid;",
  );
}

function phase20RefundBranch(): string {
  return phase20Section(
    "if p_event_type like 'refund.%' then",
    "\n  update public.payment_webhook_events set status = 'ignored', processed_at = now() where id = event_row.id;",
  );
}

function phase20DisableUpdate(): string {
  return phase20Section(
    "-- subscription.disable is the ONLY proof that a superseded subscription can",
    "  -- Refunds",
  );
}

describe("phase20 upgrade supersedes without claiming a provider cancellation", () => {
  test("an upgrade with an existing active subscription never marks it cancelled", () => {
    const supersede = supersedeSection();
    // Regression guard: this used to write status = 'cancelled' for every other
    // live row, which hid a subscription Paystack was still charging AND made it
    // unmanageable, so the owner could not stop the duplicate charge.
    expect(supersede).toContain("set status = 'cancellation_pending',");
    expect(supersede).toContain("superseded_reason = 'Replaced by a verified subscription; Paystack cancellation not yet confirmed.'");
    // Only a row that still carries a provider subscription can be pending.
    expect(supersede).toContain("and nullif(trim(provider_subscription_id), '') is not null");
    // ...and it must run before the plain 'cancelled' transition, so no
    // provider-linked live row can fall through to it.
    expect(supersede.indexOf("set status = 'cancellation_pending'"))
      .toBeLessThan(supersede.indexOf("set status = 'cancelled',"));
    expect(supersede).not.toContain("status = 'expired'");
  });

  test("the subscription that was just bought is never marked as its own replacement", () => {
    const supersede = supersedeSection();
    expect(supersede).toContain("and id <> subscription_id");
    // A plan change that reuses one provider subscription must not supersede it,
    // and an unprovable comparison (no code on the charge) is treated as live.
    expect(supersede).toContain("and provider_subscription_id is distinct from subscription_code");
    expect(supersede).toContain("and provider = 'paystack'");
    expect(supersede).toContain("and status in ('active', 'past_due')");
  });

  test("a failed provider cancellation leaves the old subscription manageable", () => {
    // Nothing in this migration can expire a superseded row: the only terminal
    // transition for it is the provider's own subscription.disable, and the
    // phase19 expiry job still looks only at active/past_due.
    expect(supersedeSection()).not.toContain("set status = 'expired'");
    expect(pastDueSql).not.toContain("cancellation_pending");
    // An unlinked or code-less live row keeps the old transition: there is
    // nothing left at Paystack that could charge.
    expect(supersedeSection()).toContain("set status = 'cancelled',");
    // The owner keeps a management route while the row is pending.
    expect(isCancellableSubscription(subscription({ status: "cancellation_pending" }))).toBe(true);
    expect(isCancellableSubscription(subscription({ status: "cancellation_pending", provider_subscription_id: null }))).toBe(false);
  });

  test("a delayed provider confirmation ends exactly the one subscription", () => {
    const disable = phase20DisableUpdate();
    expect(disable).toContain("set status = 'expired', cancel_at_period_end = true");
    expect(disable).toContain("and status in ('active', 'past_due', 'cancelled', 'cancellation_pending')");
    expect(disable).toContain("and provider_subscription_id = subscription_code");
    // A second or out-of-order disable changes nothing and is reported as such.
    expect(disable).toContain("if affected = 0 then");
    expect(supersededSql).toContain("'subscription_not_active'");
    expect(disable).not.toContain("needs_reconciliation");
    expect(disable).not.toContain("'pending'");
  });

  test("a charge on a replaced subscription is reconciled, never activated", () => {
    const handler = phase20Section(
      "create or replace function public.process_paystack_event(",
      "notify pgrst, 'reload schema';",
    );
    const reason = handler.indexOf("reason := 'subscription_superseded';");
    const reconcile = handler.indexOf("jsonb_build_object('reconciliation_required', true, 'reason', reason)");
    const activation = handler.indexOf("      update public.creator_subscriptions\n      set status = 'active',");
    // The replaced plan cannot come back next to the plan that replaced it...
    expect(reason).toBeGreaterThan(-1);
    expect(reconcile).toBeGreaterThan(reason);
    // ...and reconciliation returns before any activation can run.
    expect(activation).toBeGreaterThan(reconcile);
    expect(handler).toContain("elsif subscription_row.subscription_status = 'cancellation_pending' then");
  });

  test("a charge delivered after the subscription was ended does not restart it", () => {
    const handler = phase20Section(
      "create or replace function public.process_paystack_event(",
      "notify pgrst, 'reload schema';",
    );
    // Regression guard: activation ran for every verified charge, so a late or
    // replayed charge.success could turn a row ended by subscription.disable (or
    // by a full refund) back into 'active' and grant a plan the provider stopped.
    const ended = handler.indexOf("reason := 'subscription_ended';");
    const reconcile = handler.indexOf("jsonb_build_object('reconciliation_required', true, 'reason', reason)", ended);
    const activation = handler.indexOf("      update public.creator_subscriptions\n      set status = 'active',");
    expect(ended).toBeGreaterThan(-1);
    expect(reconcile).toBeGreaterThan(ended);
    expect(activation).toBeGreaterThan(reconcile);
    expect(handler).toContain("elsif subscription_row.subscription_status in ('cancelled', 'expired') then");
  });

  test("the new state is added to the existing constraints without redesigning them", () => {
    expect(supersededSql).toContain("drop constraint if exists creator_subscriptions_status_check");
    expect(supersededSql).toContain("drop constraint if exists payment_transactions_status_check");
    for (const status of ["incomplete", "pending", "active", "past_due", "cancelled", "expired", "needs_reconciliation", "cancellation_pending"]) {
      expect(supersededSql).toContain(`'${status}'`);
    }
    // The two status values remain as they were: nothing is renamed or removed.
    expect(supersededSql).toContain("check (status in ('pending', 'succeeded', 'failed', 'refunded', 'cancelled', 'needs_reconciliation', 'partially_refunded'));");
  });
});

describe("phase20 successful payment after non-renewal", () => {
  test("a payment already in progress when cancellation was requested keeps the flag", () => {
    const activation = phase20ActivationSection();
    // A charge dated at or before the paid-through date funded the period that
    // was already paid for, so renewal has not resumed.
    expect(activation).toContain("renewed := payment_at is not null");
    expect(activation).toContain("and subscription_row.cancel_at_period_end = true");
    expect(activation).toContain("and subscription_row.current_period_end is not null");
    expect(activation).toContain("and payment_at > subscription_row.current_period_end");
    expect(activation).toContain("payment_after_non_renewal");
  });

  test("a successful renewal after the user resumed billing clears the flag", () => {
    const activation = phase20ActivationSection();
    // Paystack does not charge a non-renewing subscription on the next payment
    // date, so a payment dated after that date proves renewal resumed.
    expect(activation).toContain("cancel_at_period_end = case when renewed then false else cancel_at_period_end end");
    expect(activation).toContain("renewal_resumed");
    // Nothing clears the flag unconditionally.
    expect(activation).not.toContain("cancel_at_period_end = false,");
    expect(activation.match(/cancel_at_period_end = case when renewed then false else cancel_at_period_end end/g)).toHaveLength(1);
  });

  test("an unparseable payment timestamp cannot clear the flag or fail the charge", () => {
    const activation = phase20ActivationSection();
    // A missing or unreadable paid_at used to fall back to now(), which beats a
    // boundary that is already in the past and so cleared the flag on a guess.
    // Only a parsed provider timestamp may prove the payment followed it.
    expect(activation).toContain("renewed := payment_at is not null");
    expect(activation).not.toContain("coalesce(payment_at, now())");
    expect(activation).toContain("payment_timestamp_unverified");

    // The cast used to sit inline in the transaction update, where a malformed
    // paid_at raised and the whole verified charge was marked failed. It is
    // parsed once, inside a handler, before it is written.
    const handler = phase20Section(
      "create or replace function public.process_paystack_event(",
      "notify pgrst, 'reload schema';",
    );
    const parse = handler.indexOf("payment_at := nullif(p_payload #>> '{data,paid_at}', '')::timestamptz;");
    const write = handler.indexOf("paid_at = coalesce(payment_at, now()),");
    expect(parse).toBeGreaterThan(-1);
    expect(handler).toContain("exception when others then");
    expect(write).toBeGreaterThan(parse);
    expect(handler).not.toContain("nullif(p_payload #>> '{data,paid_at}', '')::timestamptz, now())");
  });

  test("a delayed or replayed successful payment is a no-op, not a renewal", () => {
    const handler = phase20Section(
      "create or replace function public.process_paystack_event(",
      "notify pgrst, 'reload schema';",
    );
    const duplicate = handler.indexOf("if transaction_row.status in ('succeeded', 'refunded', 'partially_refunded') then");
    const activation = handler.indexOf("      update public.creator_subscriptions\n      set status = 'active',");
    expect(duplicate).toBeGreaterThan(-1);
    expect(activation).toBeGreaterThan(duplicate);
    expect(handler).toContain("jsonb_build_object('duplicate', true)");
  });

  test("a genuine final payment followed by provider disable ends the plan", () => {
    const disable = phase20DisableUpdate();
    // The final payment extends the paid period and keeps the cancellation; the
    // disable event then ends the row, so no entitlement outlives the payment.
    expect(disable).toContain("set status = 'expired', cancel_at_period_end = true");
    // not_renew still only schedules the end, and now records it for a pending
    // row too rather than pretending the notice never arrived.
    expect(supersededSql).toContain("set cancel_at_period_end = true, updated_at = now()");
    expect(supersededSql).toContain("and status in ('active', 'past_due', 'cancellation_pending')");
  });
});

describe("phase20 refund reporting accuracy", () => {
  test("a partial refund is reported as partial, not as a full refund", () => {
    const refund = phase20RefundBranch();
    // Regression guard: any processed refund used to set status = 'refunded',
    // which claimed the whole charge was returned.
    expect(refund).toContain("refunds_fully := refunded_total >= transaction_row.amount_cents;");
    expect(refund).toContain("set status = case when refunds_fully then 'refunded' else 'partially_refunded' end,");
    expect(refund).toContain("refunded_amount_cents = refunded_total,");
    // A partially refunded charge is not stamped as fully refunded.
    expect(refund).toContain("refunded_at = case when refunds_fully then coalesce(refunded_at, now()) else refunded_at end");
    expect(refund).not.toContain("set status = 'refunded', refunded_at = now()");
  });

  test("a replayed refund delivery cannot inflate the refunded total", () => {
    const refund = phase20RefundBranch();
    expect(refund).toContain("from public.payment_refunds r");
    expect(refund).toContain("and r.status = 'processed'");
    // payment_refunds is unique per provider refund id, and the total is read
    // back from it rather than accumulated per delivery.
    expect(refund).toContain("on conflict (provider, provider_refund_id) do update");
    expect(refund).not.toContain("refunded_amount_cents = refunded_amount_cents +");
  });

  test("only a full reversal still terminates the subscription it funded", () => {
    const refund = phase20RefundBranch();
    expect(refund).toContain("and refunds_fully then");
    expect(refund).toContain("where s.id = subscription_id");
    expect(refund).toContain("and s.status in ('active', 'past_due')");
    expect(refund).toContain("not exists (");
    expect(refund).toContain("later.status in ('succeeded', 'refunded', 'partially_refunded')");
    expect(refund).not.toContain("refund_amount >= transaction_row.amount_cents");
    // A plan is never granted by a refund.
    expect(refund).not.toMatch(/set status = 'active'/);
  });

  test("a refund that cannot be identified stays awaiting reconciliation", () => {
    const refund = phase20RefundBranch();
    const guard = refund.indexOf("refund_id_missing");
    const insert = refund.indexOf("insert into public.payment_refunds");
    expect(guard).toBeGreaterThan(-1);
    expect(insert).toBeGreaterThan(guard);
    expect(refund).toContain("set status = 'needs_reconciliation'");
  });

  test("admin revenue reports the amount returned, not the whole charge", () => {
    const summary = phase20Section(
      "create or replace function public.admin_monetization_summary(",
      "revoke all on function public.admin_monetization_summary",
    );
    expect(summary).toContain("when status = 'partially_refunded' then refunded_amount_cents");
    // The unreturned part of a partially refunded charge is still revenue.
    expect(summary).toContain("coalesce(sum(case when status in ('succeeded', 'partially_refunded') then amount_cents else 0 end), 0)");
    expect(summary).toContain("'refundedCents'");
  });
});

describe("phase20 migration compatibility", () => {
  test("exactly the three expected functions are replaced, with their grants", () => {
    const replaced = [...supersededSql.matchAll(/create or replace function public\.(\w+)/g)].map((match) => match[1]).sort();
    expect(replaced).toEqual(["admin_monetization_summary", "admin_platform_overview", "process_paystack_event"]);
    expect(supersededSql).toContain("grant execute on function public.process_paystack_event(text, text, text, text, bigint, text, jsonb, text) to service_role;");
    expect(supersededSql).toContain("revoke all on function public.process_paystack_event(text, text, text, text, bigint, text, jsonb, text) from public, anon, authenticated;");
    expect(supersededSql).toContain("grant execute on function public.admin_monetization_summary(timestamptz, timestamptz) to authenticated;");
    expect(supersededSql).toContain("revoke all on function public.admin_monetization_summary(timestamptz, timestamptz) from public;");
    expect(supersededSql).toContain("grant execute on function public.admin_platform_overview() to authenticated;");
    expect(supersededSql).toContain("revoke all on function public.admin_platform_overview() from public;");
    expect(supersededSql).toContain("p_provider_plan_code text default null");
    expect(supersededSql).toContain("language plpgsql");
    expect(supersededSql).toContain("security definer");
    expect(supersededSql).toContain("set search_path = public");
  });

  test("the admin overview counts a partially refunded charge as a confirmed payment", () => {
    const overview = phase20Section(
      "create or replace function public.admin_platform_overview(",
      "revoke all on function public.admin_platform_overview",
    );
    // Regression guard: confirmedPayments counted only 'succeeded', so a
    // partially refunded charge disappeared from the count although it arrived.
    expect(overview).toContain("'confirmedPayments', (select count(*) from public.payment_transactions where status in ('succeeded', 'partially_refunded')),");
    expect(overview).not.toContain("where status = 'succeeded'),");
    // Everything else is the phase 11 body, including its admin gate.
    expect(overview).toContain("perform public.require_verification_admin();");
    expect(overview).toContain("'paymentRecords', (select count(*) from public.payment_transactions),");
    expect(overview).toContain("'recentActivity'");
  });

  test("legacy refunds are documented, never rewritten by this file", () => {
    // A charge an earlier phase labelled 'refunded' after a partial reversal
    // keeps that label; the migration must not silently restate history.
    expect(supersededSql).toContain("Legacy refunds are NOT rewritten");
    expect(supersededSql).toContain("having coalesce(sum(r.amount_cents) filter (where r.status = 'processed'), 0) < t.amount_cents;");
    expect(supersededSql).not.toMatch(/update public\.payment_transactions\s+set status = 'partially_refunded'/);
  });

  test("entitlement is untouched and the migration writes no plan, price or code", () => {
    // Phase 20 does not replace has_monetization_entitlement, so the phase 19
    // paid-through rule is still the only source of access.
    expect(supersededSql).not.toContain("create or replace function public.has_monetization_entitlement");
    expect(supersededSql).not.toContain("create or replace function public.expire_due_creator_subscriptions");
    expect(supersededSql).not.toMatch(/(update|insert into|delete from) public\.(monetization_plans|monetization_config)/i);
    expect(supersededSql).not.toMatch(/drop (policy|index|trigger)/i);
    // The only schema changes are the two additive status values and one column.
    const alters = [...supersededSql.matchAll(/alter table public\.(\w+)/g)].map((match) => match[1]);
    expect(new Set(alters)).toEqual(new Set(["creator_subscriptions", "payment_transactions"]));
    expect(supersededSql).toContain("alter table public.payment_transactions add column if not exists refunded_amount_cents bigint not null default 0;");
  });

  test("the migration is transactional and safe to re-run", () => {
    expect(supersededSql).toContain("begin;");
    expect(supersededSql).toContain("commit;");
    expect(supersededSql).toContain("notify pgrst, 'reload schema';");
    expect(supersededSql).toContain("drop constraint if exists");
    expect(supersededSql).toContain("add column if not exists");
    // No constraint is added without dropping the previous definition first.
    expect(supersededSql.indexOf("drop constraint if exists creator_subscriptions_status_check"))
      .toBeLessThan(supersededSql.indexOf("add constraint creator_subscriptions_status_check"));
  });
});
