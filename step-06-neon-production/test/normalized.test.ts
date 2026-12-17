import { describe, expect, it } from "vitest";
import { withClient } from "../src/db/client";
import { adminUrl } from "./helpers/db";

// Checks migrations 0002 to 0005 against this run's real Postgres.
function query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
	return withClient(adminUrl(), async (client) => (await client.query<T>(sql, params)).rows);
}

const DEMO = "org_demo_stockroom";

describe("normalizing the spreadsheet", () => {
	it("1NF splits the four multi-product cells: 485 spreadsheet rows become 490 order lines", async () => {
		const [row] = await query<{ lines: number; listy: number }>(
			"select count(*)::int as lines, count(*) filter (where product_name like '%,%')::int as listy from staging.sales_1nf",
		);
		expect(row).toEqual({ lines: 490, listy: 0 });
	});

	it("3NF ends with one row per fact: 11 customers, 6 categories, 11 products, 245 orders, 490 items", async () => {
		const [row] = await query<Record<string, number>>(
			`select
				(select count(*)::int from customers where org_id = $1) as customers,
				(select count(*)::int from categories where org_id = $1) as categories,
				(select count(*)::int from products where org_id = $1) as products,
				(select count(*)::int from orders where org_id = $1) as orders,
				(select count(*)::int from order_items where org_id = $1) as items`,
			[DEMO],
		);
		expect(row).toEqual({ customers: 11, categories: 6, products: 11, orders: 245, items: 490 });
	});

	it("stores Karachi Foods' city once, from its latest order", async () => {
		const rows = await query<{ city: string }>("select city from customers where org_id = $1 and name = 'Karachi Foods'", [DEMO]);
		expect(rows).toEqual([{ city: "Hyderabad" }]);
	});

	it("keeps the price each line was sold at, even after the catalog price rose", async () => {
		const rows = await query<{ list_price: string; first_sold_at: string; order_date: string }>(
			`select p.list_price, i.unit_price as first_sold_at, o.order_date
			from order_items i
			join orders o using (org_id, order_id)
			join products p using (org_id, product_id)
			where i.org_id = $1 and p.name = 'Sunflower Oil 3L'
			order by o.order_date
			limit 1`,
			[DEMO],
		);
		expect(rows).toEqual([{ list_price: "2250.00", first_sold_at: "2100.00", order_date: "2025-12-01" }]);
	});
});

describe("the company is in every key", () => {
	it("refuses an order that points at another company's customer", async () => {
		await expect(
			query(
				`insert into orders (org_id, order_no, customer_id, order_date)
				select 'org_someone_else', 'SO-99999', customer_id, current_date from customers where org_id = $1 limit 1`,
				[DEMO],
			),
		).rejects.toThrow(/orders_org_id_customer_id_fkey/);
	});

	it("refuses a zero quantity and a duplicate customer email", async () => {
		await expect(query("update order_items set quantity = 0 where org_id = $1", [DEMO])).rejects.toThrow(/check constraint/);
		await expect(
			query("insert into customers (org_id, name, email, city) values ($1, 'Copy', 'karachifoods@example.com', 'Karachi')", [DEMO]),
		).rejects.toThrow(/customers_org_id_email_key/);
	});
});

describe("copy_demo_company (the seed)", () => {
	it("copies the demo data into a company, twice without duplicates, and leaves the demo alone", async () => {
		const target = `org_test_${crypto.randomUUID()}`;
		const first = await query<Record<string, string>>("select * from copy_demo_company($1)", [target]);
		const second = await query<Record<string, string>>("select * from copy_demo_company($1)", [target]);
		const expected = { customers: "11", products: "11", orders: "245", order_items: "490" };
		expect(first).toEqual([expected]);
		expect(second).toEqual([expected]);

		// The copy's lines point at the copy's own orders and products, never the demo's.
		const [mixed] = await query<{ n: number }>(
			`select count(*)::int as n from order_items i
			join orders o on o.org_id = i.org_id and o.order_id = i.order_id
			where i.org_id = $1 and o.order_no like 'SO-%'`,
			[target],
		);
		expect(mixed?.n).toBe(490);
		const [demo] = await query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [DEMO]);
		expect(demo?.n).toBe(245);
	});

	it("copies only the demo company's rows even as a role that skips row-level security", async () => {
		// The test superuser skips row-level security, like neondb_owner (BYPASSRLS) on Neon. With
		// another company's customer in the table, an unfiltered read would copy it too.
		const other = `org_other_${crypto.randomUUID()}`;
		await query("insert into customers (org_id, name, email, city) values ($1, 'Not Demo', 'notdemo@example.com', 'Elsewhere')", [other]);
		const target = `org_test_${crypto.randomUUID()}`;
		const [copied] = await query<Record<string, string>>("select * from copy_demo_company($1)", [target]);
		expect(copied?.customers).toBe("11");
		const [leaked] = await query<{ n: number }>("select count(*)::int as n from customers where org_id = $1 and name = 'Not Demo'", [target]);
		expect(leaked?.n).toBe(0);
	});

	it("refuses to copy the demo company into itself", async () => {
		await expect(query("select * from copy_demo_company($1)", [DEMO])).rejects.toThrow(/your own company ID/);
	});
});
