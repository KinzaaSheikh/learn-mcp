import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { withClient } from "../src/db/client";
import { QUESTION_IDS } from "../src/sales/questions";
import { callTool, rpc } from "./helpers/mcp";
import { type Connection, connectNewUser } from "./helpers/oauth";

// The three sales tools, called over /mcp as real signed-in users, against this run's
// real Postgres. Amina's company gets the demo data; Bilal's company gets nothing.
let amina: Connection;
let bilal: Connection;

beforeAll(async () => {
	amina = await connectNewUser("Amina");
	bilal = await connectNewUser("Bilal");
	await withClient(env.DATABASE_URL, (client) => client.query("select * from copy_demo_company($1)", [amina.orgId]));
});

type Rows = Record<string, string | number>[];

describe("answer_business_question", () => {
	it("answers every one of the ten questions for the signed-in company", async () => {
		for (const question of QUESTION_IDS) {
			const reply = await callTool(amina.accessToken, "answer_business_question", { question });
			expect(reply.result?.isError, question).toBeFalsy();
			const rows = reply.result?.structuredContent?.rows as Rows;
			// Every product in the demo data was sold, so only that question has no rows.
			if (question === "products_never_sold") expect(rows).toEqual([]);
			else expect(rows.length, question).toBeGreaterThan(0);
		}
	});

	it("gets the numbers right: 245 orders, and monthly revenue adds up to the total", async () => {
		const aov = await callTool(amina.accessToken, "answer_business_question", { question: "average_order_value" });
		const [totals] = aov.result?.structuredContent?.rows as Rows;
		expect(totals?.orders).toBe(245);

		const monthly = await callTool(amina.accessToken, "answer_business_question", { question: "monthly_revenue" });
		const months = monthly.result?.structuredContent?.rows as Rows;
		expect(months).toHaveLength(12);
		const sum = months.reduce((total, m) => total + Number(m.revenue), 0);
		expect(sum.toFixed(2)).toBe(totals?.revenue);
	});

	it("honours the limit on ranked lists", async () => {
		const reply = await callTool(amina.accessToken, "answer_business_question", { question: "top_products", limit: 3 });
		expect(reply.result?.structuredContent?.rows).toHaveLength(3);
	});

	it("shows the price history the copy on purpose keeps", async () => {
		const reply = await callTool(amina.accessToken, "answer_business_question", { question: "price_changes" });
		expect(reply.result?.structuredContent?.rows).toContainEqual({
			product: "Sunflower Oil 3L",
			lowest_price_sold: "2100.00",
			highest_price_sold: "2250.00",
			list_price_today: "2250.00",
		});
	});

	it("never sees another company's sales", async () => {
		const reply = await callTool(bilal.accessToken, "answer_business_question", { question: "best_customers" });
		expect(reply.result?.isError).toBeFalsy();
		expect(reply.result?.structuredContent?.rows).toEqual([]);
		expect(reply.result?.content?.[0]?.text).toContain("no sales recorded yet");
	});

	it("rejects a question that isn't one of the ten, and has no way to take SQL", async () => {
		const reply = await callTool(amina.accessToken, "answer_business_question", { question: "select * from customers" });
		expect(reply.error ?? reply.result?.isError).toBeTruthy();

		const list = await rpc(amina.accessToken, "tools/list");
		const tools = list.result?.tools as { name: string; inputSchema: { properties: Record<string, unknown> }; annotations: { readOnlyHint: boolean } }[];
		for (const name of ["describe_schema", "answer_business_question", "compare_designs"]) {
			const tool = tools.find((t) => t.name === name)!;
			expect(tool.annotations.readOnlyHint, name).toBe(true);
			expect(Object.keys(tool.inputSchema.properties ?? {}).some((p) => /sql|query|org/i.test(p)), name).toBe(false);
		}
	});
});

describe("describe_schema", () => {
	it("lists the six tables, with the company first in every primary key and this company's row counts", async () => {
		const reply = await callTool(amina.accessToken, "describe_schema");
		const tables = reply.result?.structuredContent?.tables as { table: string; primaryKey: string[]; rowsInYourCompany: number; foreignKeys: string[] }[];
		expect(tables.map((t) => t.table)).toEqual([
			"public.customers",
			"public.categories",
			"public.products",
			"public.orders",
			"public.order_items",
			"staging.flat_sales",
		]);
		for (const t of tables) expect(t.primaryKey[0], t.table).toBe("org_id");
		expect(tables.find((t) => t.table === "public.orders")?.rowsInYourCompany).toBe(245);
		expect(tables.find((t) => t.table === "public.orders")?.foreignKeys).toContain(
			"FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)",
		);
	});
});

describe("compare_designs", () => {
	it("shows Karachi Foods' revenue split across two cities in the spreadsheet", async () => {
		const reply = await callTool(amina.accessToken, "compare_designs", { question: "revenue_by_city" });
		expect(reply.result?.isError).toBeFalsy();
		const content = reply.result?.structuredContent!;
		const keys = (content.differences as { key: string }[]).map((d) => d.key);
		expect(keys).toContain("Karachi");
		expect(keys).toContain("Hyderabad");
		expect((content.anomalies as string[]).join(" ")).toContain("Karachi Foods appears with 2 different cities");
	});

	it("counts 12 customers by name and city in the spreadsheet, but 11 in the normalized design", async () => {
		const reply = await callTool(amina.accessToken, "compare_designs", { question: "customer_count" });
		expect(reply.result?.structuredContent?.differences).toEqual([{ key: "customers by name and city", flat: "12", normalized: "11" }]);
	});
});
