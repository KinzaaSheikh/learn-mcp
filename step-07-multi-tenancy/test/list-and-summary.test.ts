import { beforeAll, describe, expect, it } from "vitest";
import { withClient } from "../src/db/client";
import { adminUrl, ownerUrl } from "./helpers/db";
import { callTool } from "./helpers/mcp";
import { type Connection, connectNewUser } from "./helpers/oauth";

// list_orders and get_sales_summary over /mcp as real signed-in users, through the
// HYPERDRIVE binding as stockroom_app. Amina's company has the demo data (245 orders);
// Bilal's company has none.
let amina: Connection;
let bilal: Connection;

beforeAll(async () => {
	amina = await connectNewUser("Amina");
	bilal = await connectNewUser("Bilal");
	await withClient(ownerUrl(), (client) => client.query("select * from copy_demo_company($1)", [amina.orgId]));
});

type Order = { order_id: number; order_no: string; order_date: string; customer_id: number; customer: string; items: number; total: string };
type Page = { orders: Order[]; matching: number; next_cursor: string | null };
type SummaryRow = { key: string; detail: string | null; orders: number; units: number; revenue: string };
type Summary = { rows: SummaryRow[]; groups: number; totals: { orders: number; units: number; revenue: string } };

async function page(token: string, args: Record<string, unknown>): Promise<Page> {
	const reply = await callTool(token, "list_orders", args);
	expect(reply.result?.isError, reply.result?.content?.[0]?.text).toBeFalsy();
	return reply.result?.structuredContent as Page;
}

async function summary(token: string, args: Record<string, unknown>): Promise<Summary> {
	const reply = await callTool(token, "get_sales_summary", args);
	expect(reply.result?.isError, reply.result?.content?.[0]?.text).toBeFalsy();
	return reply.result?.structuredContent as Summary;
}

/** Follows next_cursor to the end and returns every order, in the order they came. */
async function allPages(token: string, args: Record<string, unknown>): Promise<{ orders: Order[]; pages: number }> {
	const orders: Order[] = [];
	let cursor: string | null = null;
	let pages = 0;
	do {
		const p: Page = await page(token, cursor ? { ...args, cursor } : args);
		orders.push(...p.orders);
		cursor = p.next_cursor;
		pages++;
		expect(pages).toBeLessThan(50);
	} while (cursor);
	return { orders, pages };
}

const newestFirst = (a: Order, b: Order) => (a.order_date === b.order_date ? b.order_id - a.order_id : a.order_date < b.order_date ? 1 : -1);

describe("list_orders", () => {
	it("returns a small first page, newest first, and says how many match", async () => {
		const first = await page(amina.accessToken, {});
		expect(first.orders).toHaveLength(20);
		expect(first.matching).toBe(245);
		expect(first.next_cursor).toEqual(expect.any(String));
		expect([...first.orders].sort(newestFirst)).toEqual(first.orders);
	});

	// Claude shows the model only the text reply, not structuredContent, so the text alone must
	// be enough to page on and to find a customer_id for create_order.
	it("puts next_cursor and each customer_id in the text reply", async () => {
		const reply = await callTool(amina.accessToken, "list_orders", { limit: 5 });
		const text: string = reply.result?.content?.[0]?.text ?? "";
		const structured = reply.result?.structuredContent as Page;
		expect(structured.next_cursor).toEqual(expect.any(String));
		expect(text).toContain(`cursor: ${structured.next_cursor}`);
		for (const o of structured.orders) expect(text).toContain(`(customer_id ${o.customer_id})`);

		// The cursor copied from the text gets the second page.
		const cursor = /cursor: (\S+)$/m.exec(text)?.[1];
		const second = await page(amina.accessToken, { limit: 5, cursor });
		expect(second.orders[0]?.order_id).not.toBe(structured.orders[0]?.order_id);

		const last = await callTool(amina.accessToken, "list_orders", { limit: 50, from: "2000-01-01", to: "2000-01-02" });
		expect(last.result?.content?.[0]?.text).not.toMatch(/cursor:/);
	});

	it("pages through every order exactly once", async () => {
		const { orders, pages } = await allPages(amina.accessToken, { limit: 50 });
		expect(pages).toBe(5);
		expect(orders).toHaveLength(245);
		expect(new Set(orders.map((o) => o.order_id)).size).toBe(245);
		expect([...orders].sort(newestFirst)).toEqual(orders);
	});

	it("filters by a date range, inclusive at both ends", async () => {
		const { orders } = await allPages(amina.accessToken, { from: "2026-03-01", to: "2026-03-31", limit: 50 });
		expect(orders.length).toBeGreaterThan(0);
		expect(orders.every((o) => o.order_date >= "2026-03-01" && o.order_date <= "2026-03-31")).toBe(true);
		const march = await summary(amina.accessToken, { group_by: "month", from: "2026-03-01", to: "2026-03-31" });
		expect(orders).toHaveLength(march.totals.orders);
	});

	it("filters by part of a customer's name, in any case", async () => {
		const { orders } = await allPages(amina.accessToken, { customer: "QUETTA", limit: 50 });
		expect(orders.length).toBeGreaterThan(0);
		expect(orders.every((o) => o.customer.toLowerCase().includes("quetta"))).toBe(true);
	});

	it("filters by part of a product's name, matching the orders that contain it", async () => {
		const { orders } = await allPages(amina.accessToken, { product: "sunflower", limit: 50 });
		const expected = await withClient(adminUrl(), async (client) => {
			const { rows } = await client.query<{ n: number }>(
				`select count(distinct i.order_id)::int as n from order_items i
				join products p on p.org_id = i.org_id and p.product_id = i.product_id
				where i.org_id = $1 and p.name ilike '%sunflower%'`,
				[amina.orgId],
			);
			return rows[0]?.n;
		});
		expect(orders).toHaveLength(expected!);
	});

	it("takes % and _ in a name filter literally", async () => {
		const p = await page(amina.accessToken, { customer: "%" });
		expect(p.matching).toBe(0);
	});

	it("refuses a cursor from a search with different filters", async () => {
		const first = await page(amina.accessToken, { limit: 5 });
		const reply = await callTool(amina.accessToken, "list_orders", { customer: "quetta", cursor: first.next_cursor });
		expect(reply.result?.isError).toBe(true);
		expect(reply.result?.content?.[0]?.text).toMatch(/different filters/);
	});

	it("refuses a cursor it didn't make, and a backwards date range, with a way forward", async () => {
		const garbage = await callTool(amina.accessToken, "list_orders", { cursor: "not-a-cursor" });
		expect(garbage.result?.isError).toBe(true);
		expect(garbage.result?.content?.[0]?.text).toMatch(/Leave cursor out/);

		const backwards = await callTool(amina.accessToken, "list_orders", { from: "2026-05-01", to: "2026-04-01" });
		expect(backwards.result?.isError).toBe(true);
		expect(backwards.result?.content?.[0]?.text).toMatch(/backwards/);
	});

	it("refuses a page bigger than 50", async () => {
		const reply = await callTool(amina.accessToken, "list_orders", { limit: 500 });
		expect(reply.error ?? reply.result?.isError).toBeTruthy();
	});

	it("never shows another company's orders, and refuses that company's cursor", async () => {
		const empty = await page(bilal.accessToken, {});
		expect(empty).toEqual({ orders: [], matching: 0, next_cursor: null });

		const aminas = await page(amina.accessToken, { limit: 5 });
		const borrowed = await callTool(bilal.accessToken, "list_orders", { limit: 5, cursor: aminas.next_cursor });
		expect(borrowed.result?.isError).toBe(true);
		expect(borrowed.result?.content?.[0]?.text).toMatch(/isn't one list_orders made for you/);
		expect(borrowed.result?.structuredContent).toBeUndefined();
	});

	it("refuses a cursor that was changed by even one character", async () => {
		const first = await page(amina.accessToken, { limit: 5 });
		const cursor = first.next_cursor!;
		const [body, signature] = cursor.split(".");
		// Rewrite the payload to jump to a different place in the list, keeping the old signature.
		const payload = JSON.parse(atob(body!.replace(/-/g, "+").replace(/_/g, "/")));
		payload.d.id = 1;
		const forged = `${btoa(JSON.stringify(payload)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}.${signature}`;
		const reply = await callTool(amina.accessToken, "list_orders", { limit: 5, cursor: forged });
		expect(reply.result?.isError).toBe(true);
		expect(reply.result?.content?.[0]?.text).toMatch(/isn't one list_orders made for you/);
	});
});

describe("get_sales_summary", () => {
	it("by month matches answer_business_question's monthly revenue exactly", async () => {
		const s = await summary(amina.accessToken, { group_by: "month" });
		const q = await callTool(amina.accessToken, "answer_business_question", { question: "monthly_revenue" });
		const months = q.result?.structuredContent?.rows as { month: string; revenue: string }[];
		expect(s.rows.map((r) => ({ month: r.key, revenue: r.revenue }))).toEqual(months);
		expect(s.groups).toBe(12);
		expect(s.totals.orders).toBe(245);
		const sum = s.rows.reduce((total, r) => total + Number(r.revenue), 0);
		expect(sum.toFixed(2)).toBe(s.totals.revenue);
	});

	it("by product returns the top N with their category, and how many there are in all", async () => {
		const s = await summary(amina.accessToken, { group_by: "product", limit: 3 });
		expect(s.rows).toHaveLength(3);
		expect(s.groups).toBeGreaterThan(3);
		expect(s.rows.every((r) => typeof r.detail === "string")).toBe(true);
		const revenue = s.rows.map((r) => Number(r.revenue));
		expect([...revenue].sort((a, b) => b - a)).toEqual(revenue);
		const top = await callTool(amina.accessToken, "answer_business_question", { question: "top_products", limit: 3 });
		expect(s.rows.map((r) => r.key)).toEqual((top.result?.structuredContent?.rows as { product: string }[]).map((r) => r.product));
	});

	it("by customer for a date range only counts orders in that range", async () => {
		const s = await summary(amina.accessToken, { group_by: "customer", from: "2026-03-01", to: "2026-03-31", limit: 25 });
		const march = await summary(amina.accessToken, { group_by: "month", from: "2026-03-01", to: "2026-03-31" });
		expect(march.rows.map((r) => r.key)).toEqual(["2026-03"]);
		expect(s.totals).toEqual(march.totals);
		expect(s.rows.every((r) => r.orders <= march.totals.orders)).toBe(true);
	});

	it("says so plainly when there are no sales, and never shows another company's", async () => {
		const s = await summary(bilal.accessToken, { group_by: "customer" });
		expect(s).toEqual({ group_by: "customer", rows: [], groups: 0, totals: { orders: 0, units: 0, revenue: "0.00" } });
	});

	it("refuses a backwards date range", async () => {
		const reply = await callTool(amina.accessToken, "get_sales_summary", { group_by: "month", from: "2026-05-01", to: "2026-04-01" });
		expect(reply.result?.isError).toBe(true);
	});
});
