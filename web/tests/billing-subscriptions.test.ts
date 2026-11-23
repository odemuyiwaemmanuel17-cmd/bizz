import { beforeEach, describe, expect, test, vi } from "vitest";

/**
 * The billing overview must return every live subscription the owner may
 * choose from, in a stable order, without provider identifiers. The Billing UI
 * builds its selection list from this payload, so a regression here would
 * silently reintroduce "manage the newest row" behaviour.
 */

const db = vi.hoisted(() => ({
  subscriptions: [] as Array<Record<string, unknown>>,
  user: { id: "user-a" } as { id: string },
  expiryCalls: 0,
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
      rpc: async () => {
        db.expiryCalls += 1;
        return { error: null };
      },
      from(table: string) {
        const filters: Record<string, unknown> = {};
        const orders: Array<{ column: string; ascending: boolean }> = [];
        let limit = Number.POSITIVE_INFINITY;
        db.queries.push({ table, filters, orders });
        const rows = () => {
          // Rows only exist for the subscription table in this stub; the
          // transaction and payout queries are irrelevant here.
          if (table !== "creator_subscriptions") return [];
          return db.subscriptions
            .filter((row) => Object.entries(filters).every(([key, value]) => (Array.isArray(value) ? value.includes(row[key]) : row[key] === value)))
            .sort((a, b) => {
              for (const { column, ascending } of orders) {
                const left = String(a[column] ?? "");
                const right = String(b[column] ?? "");
                if (left === right) continue;
                return (left < right ? -1 : 1) * (ascending ? 1 : -1);
              }
              return 0;
            })
            .slice(0, limit);
        };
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
          or: () => chain,
          order: (column: string, options?: { ascending?: boolean }) => {
            orders.push({ column, ascending: options?.ascending !== false });
            return chain;
          },
          limit: (value: number) => {
            limit = value;
            return chain;
          },
          maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
          then: (resolve: (value: unknown) => unknown) => resolve({ data: rows(), error: null }),
        };
        return chain;
      },
    }),
    authenticatedUser: async () => db.user,
  };
});

const { default: transactionsHandler } = await import("../api/paystack/transactions.mjs");

interface StubResponse {
  statusCode: number;
  body: Record<string, unknown> | null;
  setHeader: (name: string, value: string) => StubResponse;
  status: (code: number) => StubResponse;
  send: (body: string) => StubResponse;
}

async function callTransactions(): Promise<StubResponse> {
  const res: StubResponse = {
    statusCode: 0,
    body: null,
    setHeader: () => res,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    send(body: string) {
      res.body = JSON.parse(body) as Record<string, unknown>;
      return res;
    },
  };
  await transactionsHandler({ method: "GET", headers: { authorization: "Bearer token" } } as never, res as never);
  return res;
}

function subscription(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "sub-1",
    creator_id: "user-a",
    plan_code: "pro_monthly",
    status: "active",
    provider: "paystack",
    provider_subscription_id: "SUB_secret_provider_code",
    current_period_end: "2099-06-01T00:00:00.000Z",
    cancel_at_period_end: false,
    created_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function liveList(body: Record<string, unknown> | null): Array<Record<string, unknown>> {
  const rows = body?.liveSubscriptions;
  expect(Array.isArray(rows)).toBe(true);
  return rows as Array<Record<string, unknown>>;
}

beforeEach(() => {
  db.subscriptions = [];
  db.user = { id: "user-a" };
  db.expiryCalls = 0;
  db.queries = [];
});

describe("GET /api/paystack/transactions liveSubscriptions", () => {
  test("returns both active subscriptions instead of one newest row", async () => {
    db.subscriptions = [
      subscription({ id: "newer", created_at: "2026-02-01T00:00:00.000Z", provider_subscription_id: "SUB_second" }),
      subscription({ id: "older", created_at: "2026-01-01T00:00:00.000Z" }),
    ];
    const res = await callTransactions();
    expect(res.statusCode).toBe(200);
    expect(liveList(res.body).map((row) => row.id)).toEqual(["newer", "older"]);
    // The owner is the only filter that decides which rows are visible.
    const liveQuery = db.queries.find((query) => query.table === "creator_subscriptions"
      && Array.isArray(query.filters.status)
      && query.filters.status.includes("active")
      && query.filters.status.includes("past_due"));
    expect(liveQuery?.filters).toMatchObject({ creator_id: "user-a", status: ["active", "past_due"] });
    expect(liveQuery?.orders).toEqual([
      { column: "created_at", ascending: false },
      { column: "id", ascending: false },
    ]);
    expect(db.expiryCalls).toBe(1);
  });

  test("returns an active subscription next to a past-due one, both manageable", async () => {
    db.subscriptions = [
      subscription({ id: "active", created_at: "2026-01-01T00:00:00.000Z" }),
      subscription({ id: "due", status: "past_due", created_at: "2026-02-01T00:00:00.000Z", cancel_at_period_end: true }),
    ];
    const res = await callTransactions();
    const rows = liveList(res.body);
    expect(rows.map((row) => row.id)).toEqual(["due", "active"]);
    expect(rows.map((row) => row.status)).toEqual(["past_due", "active"]);
    expect(rows.every((row) => row.cancellable === true)).toBe(true);
    expect(rows.find((row) => row.id === "due")?.cancelAtPeriodEnd).toBe(true);
    // A past-due row never becomes the current paid plan; the active row does.
    expect((res.body?.subscription as Record<string, unknown> | undefined)?.id).toBe("active");
  });

  test("a single live row is the only entry in the list", async () => {
    db.subscriptions = [subscription({ id: "only" })];
    const res = await callTransactions();
    expect(liveList(res.body).map((row) => row.id)).toEqual(["only"]);
  });

  test("lapsed and unverified rows are never offered for selection", async () => {
    db.subscriptions = [
      subscription({ id: "expired", status: "expired" }),
      subscription({ id: "pending", status: "pending" }),
      subscription({ id: "review", status: "needs_reconciliation" }),
      subscription({ id: "cancelled", status: "cancelled" }),
    ];
    const res = await callTransactions();
    expect(liveList(res.body)).toEqual([]);
  });

  test("a live row that cannot be managed is still listed, flagged not cancellable", async () => {
    db.subscriptions = [subscription({ id: "no-code", provider_subscription_id: null })];
    const res = await callTransactions();
    const rows = liveList(res.body);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.cancellable).toBe(false);
  });

  test("never exposes provider subscription codes or owner identifiers", async () => {
    db.subscriptions = [
      subscription({ id: "a", provider_subscription_id: "SUB_secret_provider_code" }),
      subscription({ id: "b", status: "past_due", provider_subscription_id: "SUB_other_secret" }),
    ];
    const res = await callTransactions();
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain("SUB_secret_provider_code");
    expect(serialized).not.toContain("SUB_other_secret");
    expect(serialized).not.toContain("creator_id");
    for (const row of liveList(res.body)) {
      expect(Object.keys(row).sort()).toEqual([
        "cancelAtPeriodEnd",
        "cancellable",
        "createdAt",
        "currentPeriodEnd",
        "id",
        "planCode",
        "status",
      ]);
    }
  });

  test("scopes every lookup to the authenticated owner", async () => {
    db.subscriptions = [subscription({ id: "mine" })];
    await callTransactions();
    const scoped = db.queries.filter((query) => query.table === "creator_subscriptions");
    expect(scoped.length).toBeGreaterThan(0);
    for (const query of scoped) expect(query.filters.creator_id).toBe("user-a");
  });
});
