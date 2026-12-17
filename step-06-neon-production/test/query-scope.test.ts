import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { withClient } from "../src/db/client";
import { createOrder, OrderRejected } from "../src/sales/create-order";
import { GROUP_BY, listOrders, salesSummary } from "../src/sales/orders";
import { QUESTION_IDS, QUESTIONS } from "../src/sales/questions";
import { COMPARISON_IDS, COMPARISONS } from "../src/tools/compare-designs";
import { COUNT_ROWS_SQL } from "../src/tools/describe-schema";
import { adminUrl, connectorUrl, ownerUrl } from "./helpers/db";

// The check the data matrix CAN'T do (book lesson 19.12).
//
// Row-level security hides other companies' rows from every query, so a tool query that
// forgets "org_id = $1" still returns the right answer, and the matrix passes. The bug is real
// all the same: the day the policy is wrong, or the query runs as a role that skips it (a
// script as neondb_owner, which has BYPASSRLS on Neon), it leaks.
//
// So this runs every query the tools run TWICE, for company A:
//   1. as the server's superuser, which skips row-level security, with no company set: the
//      query's own WHERE clauses are the only thing keeping it to company A;
//   2. the way the Worker runs it: as stockroom_app, with company A set, policies on.
// The answers must be identical. A query without its company filter picks up the demo
// company's and other companies' rows in run 1, and the answers differ.

const DEMO = "org_demo_stockroom";
const A = `org_query_scope_${Date.now()}`;
const B = `org_query_scope_b_${Date.now()}`;

/** Run 1: no policies. Rolled back, so nothing it writes stays. */
const bypassing = <T>(work: (c: Client) => Promise<T>) =>
	withClient(adminUrl(), async (c) => {
		await c.query("begin");
		try {
			return await work(c);
		} finally {
			await c.query("rollback");
		}
	});

/** Run 2: as the Worker, company A set for the transaction. */
const asWorker = <T>(work: (c: Client) => Promise<T>) =>
	withClient(connectorUrl(), async (c) => {
		await c.query("begin");
		try {
			await c.query("select set_config('app.tenant_id', $1, true)", [A]);
			return await work(c);
		} finally {
			await c.query("rollback");
		}
	});

async function same<T>(work: (c: Client) => Promise<T>): Promise<void> {
	const unscoped = await bypassing(work);
	const scoped = await asWorker(work);
	expect(unscoped).toEqual(scoped);
}

beforeAll(async () => {
	// Company A and company B both get the demo data, so a query that forgets the company
	// would count three companies' sales (demo, A and B) instead of one.
	await withClient(ownerUrl(), async (c) => {
		await c.query("select * from copy_demo_company($1)", [A]);
		await c.query("select * from copy_demo_company($1)", [B]);
	});
	// Sanity: the demo company still has its rows, so run 1 has something to leak.
	const [demo] = await withClient(adminUrl(), async (c) => (await c.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [DEMO])).rows);
	expect(demo!.n).toBeGreaterThan(0);
});

describe("every tool query filters on the company by itself, without row-level security", () => {
	it.each(QUESTION_IDS)("answer_business_question %s", async (id) => {
		const { sql, ranked } = QUESTIONS[id];
		await same(async (c) => (await c.query(sql, ranked ? [A, 20] : [A])).rows);
	});

	it.each([
		["no filters", {}],
		["a date range", { from: "2026-03-01", to: "2026-05-31" }],
		["a customer", { customer: "foods" }],
		["a product", { product: "oil" }],
	])("list_orders with %s", async (_what, filters) => {
		await same((c) => listOrders(c, A, filters, 50, null));
		await same((c) => listOrders(c, A, filters, 5, { date: "2026-06-30", id: 2_000_000_000 }));
	});

	it.each(GROUP_BY)("get_sales_summary by %s", async (groupBy) => {
		await same((c) => salesSummary(c, A, groupBy, {}, 25));
		await same((c) => salesSummary(c, A, groupBy, { from: "2026-02-01", to: "2026-04-30" }, 5));
	});

	it.each(COMPARISON_IDS)("compare_designs %s, both designs", async (id) => {
		await same(async (c) => (await c.query(COMPARISONS[id].flat, [A])).rows);
		await same(async (c) => (await c.query(COMPARISONS[id].normalized, [A])).rows);
	});

	it("describe_schema's row counts", async () => {
		await same(async (c) => (await c.query(COUNT_ROWS_SQL, [A])).rows);
	});

	it("create_order's lookups refuse company B's customer and products even with no policies", async () => {
		const [theirs] = await withClient(adminUrl(), async (c) => (await c.query<{ id: string }>("select customer_id::text as id from customers where org_id = $1 limit 1", [B])).rows);
		const [mine] = await withClient(adminUrl(), async (c) => (await c.query<{ id: string }>("select customer_id::text as id from customers where org_id = $1 limit 1", [A])).rows);
		// B's customer ID, for company A: must be "not found", policies or not.
		await expect(
			bypassing((c) => createOrder(c, A, "test-user", { customerId: Number(theirs!.id), orderDate: "2026-12-01", items: [{ product: "Basmati Rice 5kg", quantity: 1 }] })),
		).rejects.toThrow(OrderRejected);
		// A's own customer works, and the order it builds is the same either way.
		const order = { customerId: Number(mine!.id), orderDate: "2026-12-01", items: [{ product: "Basmati Rice 5kg", quantity: 2 }] };
		await same(async (c) => {
			const created = await createOrder(c, A, "test-user", order);
			return { ...created, order_id: 0, items: created.items.map((i) => ({ ...i, product_id: 0 })) };
		});
	});
});
