import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { withClient } from "../src/db/client";
import { QUESTION_IDS } from "../src/sales/questions";
import { COMPARISON_IDS } from "../src/tools/compare-designs";
import { adminUrl, connectorUrl, ownerUrl } from "./helpers/db";
import { callTool } from "./helpers/mcp";
import { type Connection, connectNewUser } from "./helpers/oauth";

// The data matrix (book lesson 19.12): act as one company against EVERY business table and
// EVERY tool, and find nothing of another company's. It tries reads, writes, a company that
// isn't set, and the catalog rules from lesson 19.10.
//
// Company A (Amina) has the demo data. Company B (Bilal) has a few rows of its own. Other
// test files add more companies to the same database, which only makes the matrix stricter.

const BUSINESS_TABLES = [
	"public.customers",
	"public.categories",
	"public.products",
	"public.orders",
	"public.order_items",
	"public.order_counters",
	"staging.flat_sales",
	"staging.sales_1nf",
	"staging.orders_2nf",
	"staging.products_2nf",
	"staging.order_lines_2nf",
] as const;

const DEMO = "org_demo_stockroom";
let amina: Connection;
let bilal: Connection;
let aminaCustomerId: number;
let aminaCustomerNames: string[];
// Every table keyed by company, for the catalog rules: the business tables plus public.tenants
// and public.company_settings (step 7). Not every company has a row in them, so they stay out of
// the row matrix below; test/tenant-router.test.ts and test/company-tools.test.ts cover their rows.
const COMPANY_TABLES = [...BUSINESS_TABLES, "public.tenants", "public.company_settings"];

const admin = async <T>(sql: string, params: unknown[] = []) => withClient(adminUrl(), async (c) => (await c.query(sql, params)).rows as T[]);

/**
 * Runs `work` as stockroom_app, the Worker's role, in a transaction with `orgId` set the way
 * forTenant sets it (or none, for null), and always rolls back, so a write that wrongly
 * succeeds leaves nothing behind.
 */
async function asConnector<T>(orgId: string | null, work: (client: Client) => Promise<T>): Promise<T> {
	return withClient(connectorUrl(), async (client) => {
		await client.query("begin");
		try {
			if (orgId) await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
			return await work(client);
		} finally {
			await client.query("rollback").catch(() => {});
		}
	});
}

const count = (orgId: string | null, sql: string, params: unknown[] = []) =>
	asConnector(orgId, async (c) => (await c.query<{ n: number }>(sql, params)).rows[0]!.n);

beforeAll(async () => {
	amina = await connectNewUser("Amina");
	bilal = await connectNewUser("Bilal");
	// Seeded by the owner, through copy_demo_company, which must set the company itself.
	await withClient(ownerUrl(), (c) => c.query("select * from copy_demo_company($1)", [amina.orgId]));
	const [cat] = await admin<{ category_id: string }>("insert into categories (org_id, name) values ($1, 'Stationery') returning category_id::text", [bilal.orgId]);
	await admin("insert into products (org_id, category_id, name, list_price) values ($1, $2, 'Notebook A5', 250.00)", [bilal.orgId, cat!.category_id]);
	const [bc] = await admin<{ customer_id: string }>(
		"insert into customers (org_id, name, email, city) values ($1, 'Bilal Books', 'books@example.com', 'Multan') returning customer_id::text",
		[bilal.orgId],
	);
	const made = await callTool(bilal.accessToken, "create_order", { customer_id: Number(bc!.customer_id), items: [{ product: "Notebook A5", quantity: 3 }] });
	expect(made.result?.isError, made.result?.content?.[0]?.text).toBeFalsy();

	const customers = await admin<{ customer_id: string; name: string }>("select customer_id::text, name from customers where org_id = $1 order by customer_id", [amina.orgId]);
	aminaCustomerId = Number(customers[0]!.customer_id);
	aminaCustomerNames = customers.map((c) => c.name);
});

describe("the catalog (lesson 19.10)", () => {
	it("has row-level security enabled AND forced on every table that has an org_id", async () => {
		const tables = await admin<{ table: string; enabled: boolean; forced: boolean }>(
			`select n.nspname || '.' || c.relname as table, c.relrowsecurity as enabled, c.relforcerowsecurity as forced
			from pg_class c join pg_namespace n on n.oid = c.relnamespace
			where c.relkind in ('r', 'p') and n.nspname in ('public', 'staging')
				and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped)
			order by 1`,
		);
		expect(tables.map((t) => t.table).sort()).toEqual([...COMPANY_TABLES].sort());
		for (const t of tables) expect(t, t.table).toMatchObject({ enabled: true, forced: true });
	});

	it("gives neither the owner nor the connector TRUNCATE, which row-level security doesn't cover", async () => {
		const truncatable = await admin<{ role: string; table: string }>(
			`select r.rolname as role, t.t as table
			from unnest($1::text[]) as t (t)
			cross join pg_roles r
			where r.rolname in ('learn_mcp_owner', 'stockroom_app') and has_table_privilege(r.rolname, t.t, 'TRUNCATE')`,
			[[...COMPANY_TABLES]],
		);
		expect(truncatable).toEqual([]);
	});

	it("lets the connector reach no SECURITY DEFINER function, non-invoker view or materialized view", async () => {
		const definers = await admin<{ name: string }>(
			`select p.oid::regprocedure::text as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
			where p.prosecdef and n.nspname not in ('pg_catalog', 'information_schema') and has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
		);
		expect(definers).toEqual([]);
		const views = await admin<{ name: string }>(
			`select n.nspname || '.' || c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
			where n.nspname not in ('pg_catalog', 'information_schema')
				and (c.relkind = 'm' or (c.relkind = 'v' and not coalesce('security_invoker=true' = any(c.reloptions), false)))
				and has_table_privilege('stockroom_app', c.oid, 'SELECT')`,
		);
		expect(views).toEqual([]);
	});
});

describe("every table, as the connector role", () => {
	it.each(BUSINESS_TABLES)("%s: company B sees only its own rows", async (table) => {
		expect(await count(bilal.orgId, `select count(*)::int as n from ${table} where org_id <> $1`, [bilal.orgId])).toBe(0);
	});

	it.each(BUSINESS_TABLES)("%s: with no company set, nothing at all (fails closed)", async (table) => {
		expect(await count(null, `select count(*)::int as n from ${table}`)).toBe(0);
	});

	it.each(BUSINESS_TABLES)("%s: the owning company does see its rows (the policy isn't just hiding everything)", async (table) => {
		const owner = table === "public.order_counters" ? bilal.orgId : DEMO;
		expect(await count(owner, `select count(*)::int as n from ${table}`)).toBeGreaterThan(0);
	});

	it("company B can't update or delete company A's rows: they aren't there for it (USING)", async () => {
		const touched = await asConnector(bilal.orgId, async (c) => (await c.query("update public.customers set city = 'Moved' where org_id = $1", [amina.orgId])).rowCount);
		expect(touched).toBe(0);
	});

	// WITH CHECK: writing a row that belongs to another company must fail, whether by INSERT or
	// by moving one of your own rows there with UPDATE. RLS checks the row as it is written,
	// before foreign keys, so the IDs here don't have to exist.
	const writes: [string, string][] = [
		["public.customers", "insert into public.customers (org_id, name, email, city) values ($1, 'Planted', 'planted@example.com', 'Nowhere')"],
		["public.categories", "insert into public.categories (org_id, name) values ($1, 'Planted')"],
		["public.products", "insert into public.products (org_id, category_id, name, list_price) values ($1, 1, 'Planted', 1)"],
		["public.orders", "insert into public.orders (org_id, order_no, customer_id, order_date) values ($1, 'SO-PLANTED', 1, '2026-01-01')"],
		["public.order_items", "insert into public.order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, 1, 1, 1, 1)"],
		["public.order_counters", "insert into public.order_counters (org_id, last_no) values ($1, 999)"],
	];
	it.each(writes)("%s: company B can't insert a row for company A (WITH CHECK)", async (_table, sql) => {
		await expect(asConnector(bilal.orgId, (c) => c.query(sql, [amina.orgId]))).rejects.toThrow(/row-level security/);
	});

	it("company B can't move its own row to company A (WITH CHECK on UPDATE)", async () => {
		await expect(asConnector(bilal.orgId, (c) => c.query("update public.customers set org_id = $1 where org_id = $2", [amina.orgId, bilal.orgId]))).rejects.toThrow(
			/row-level security/,
		);
	});
});

describe("every tool, as company B", () => {
	const calls: [string, Record<string, unknown>][] = [
		["list_orders", {}],
		["list_orders", { customer: "a" }],
		["get_sales_summary", { group_by: "month" }],
		["get_sales_summary", { group_by: "product", limit: 25 }],
		["get_sales_summary", { group_by: "customer", limit: 25 }],
		["describe_schema", {}],
		["who_am_i", {}],
		...QUESTION_IDS.map((question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 20 }]),
		...COMPARISON_IDS.map((comparison): [string, Record<string, unknown>] => ["compare_designs", { question: comparison }]),
	];

	it.each(calls)("%s %j shows nothing of company A's", async (tool, args) => {
		const reply = await callTool(bilal.accessToken, tool, args);
		expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
		const text = JSON.stringify(reply.result);
		// A's (and the demo company's) order numbers are SO-01001 to SO-01245; B's start at SO-00001.
		expect(text).not.toMatch(/SO-01\d{3}/);
		for (const name of aminaCustomerNames) expect(text, name).not.toContain(name);
		expect(text).not.toContain(amina.orgId);
	});

	it("describe_schema counts only company B's rows", async () => {
		const reply = await callTool(bilal.accessToken, "describe_schema", {});
		const tables = reply.result?.structuredContent?.tables as { table: string; rowsInYourCompany: number }[];
		expect(tables.find((t) => t.table === "public.orders")?.rowsInYourCompany).toBe(1);
		expect(tables.find((t) => t.table === "public.customers")?.rowsInYourCompany).toBe(1);
	});

	it("create_order can't use company A's customer or products, and the reply can't tell them apart from ones that don't exist", async () => {
		const theirs = await callTool(bilal.accessToken, "create_order", { customer_id: aminaCustomerId, items: [{ product: "Notebook A5", quantity: 1 }] });
		const nobodys = await callTool(bilal.accessToken, "create_order", { customer_id: 99_999_999, items: [{ product: "Notebook A5", quantity: 1 }] });
		expect(theirs.result?.isError).toBe(true);
		expect(theirs.result?.content?.[0]?.text.replace(/\d+/g, "N")).toBe(nobodys.result?.content?.[0]?.text.replace(/\d+/g, "N"));
		const product = await callTool(bilal.accessToken, "create_order", { customer_id: aminaCustomerId, items: [{ product: "Sunflower Oil 3L", quantity: 1 }] });
		expect(product.result?.isError).toBe(true);
		expect(JSON.stringify(product.result)).not.toMatch(/similar names/);
	});
});

describe("every tool, as company A (the matrix also needs the right rows to show)", () => {
	it("sees its own 245 orders through every data tool", async () => {
		const list = await callTool(amina.accessToken, "list_orders", {});
		expect(list.result?.structuredContent?.matching).toBe(245);
		const summary = await callTool(amina.accessToken, "get_sales_summary", { group_by: "month" });
		expect(summary.result?.structuredContent?.totals?.orders).toBe(245);
		const aov = await callTool(amina.accessToken, "answer_business_question", { question: "average_order_value" });
		expect(aov.result?.structuredContent?.rows?.[0]?.orders).toBe(245);
		const schema = await callTool(amina.accessToken, "describe_schema", {});
		const tables = schema.result?.structuredContent?.tables as { table: string; rowsInYourCompany: number }[];
		expect(tables.find((t) => t.table === "public.orders")?.rowsInYourCompany).toBe(245);
		for (const comparison of COMPARISON_IDS) {
			const compared = await callTool(amina.accessToken, "compare_designs", { question: comparison });
			expect(JSON.stringify(compared.result?.structuredContent), comparison).toMatch(/\d/);
			expect(compared.result?.isError, comparison).toBeFalsy();
		}
	});
});
