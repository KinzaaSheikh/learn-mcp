import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withClient } from "../src/db/client";

// Checks migration 0001 against this run's real Postgres: the flat spreadsheet is loaded,
// and it has the problems the normalization in the next migrations must fix.
function query<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
	return withClient(env.DATABASE_URL, async (client) => (await client.query<T>(sql)).rows);
}

describe("staging.flat_sales (migration 0001)", () => {
	it("holds a year of order lines: 485 rows from 2025-12-01 to 2026-11-29", async () => {
		const [row] = await query<{ rows: number; first: string; last: string }>(
			"select count(*)::int as rows, min(order_date)::text as first, max(order_date)::text as last from staging.flat_sales",
		);
		expect(row).toEqual({ rows: 485, first: "2025-12-01", last: "2026-11-29" });
	});

	it("has an update anomaly: Karachi Foods is in two cities", async () => {
		const cities = await query<{ customer_city: string }>(
			"select distinct customer_city from staging.flat_sales where customer_name = 'Karachi Foods' order by 1",
		);
		expect(cities.map((c) => c.customer_city)).toEqual(["Hyderabad", "Karachi"]);
	});

	it("breaks first normal form: four rows hold several products in one cell", async () => {
		const [row] = await query<{ rows: number }>("select count(*)::int as rows from staging.flat_sales where product_name like '%,%'");
		expect(row?.rows).toBe(4);
	});

	it("keeps the sale price per row: Sunflower Oil sold at both 2100.00 and 2250.00", async () => {
		const prices = await query<{ unit_price: string }>(
			"select distinct unit_price from staging.flat_sales where product_name = 'Sunflower Oil 3L' order by 1",
		);
		expect(prices.map((p) => p.unit_price)).toEqual(["2100.00", "2250.00"]);
	});
});
