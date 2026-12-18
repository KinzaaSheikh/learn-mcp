import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { withClient } from "../../src/db/client";
import { QUESTION_IDS } from "../../src/sales/questions";
import { COMPARISON_IDS } from "../../src/tools/compare-designs";
import { adminUrl, connectorUrl, enterpriseAdminUrl, enterpriseOwnerUrl, ownerUrl } from "../helpers/db";
import { callTool, type RpcReply, rpc } from "../helpers/mcp";
import { authorize, BASE, type Connection, connectNewUser, signUp } from "../helpers/oauth";

// The cross-tenant suite (step 7, prompt 7; book lessons 18.13 and 19.12).
//
// Two companies, as TENANCY.md decides:
//   A: shared tier, in the shared tables with row-level security (HYPERDRIVE).
//   B: enterprise tier, in its own database (HYPERDRIVE_ENTERPRISE_DEMO).
// Plus N, a second shared-tier company in the same tables as A, because guessed IDs only mean
// something between companies whose rows share a table.
//
// Each company is seeded with the demo data and given markers only it has: a renamed customer,
// its settings, its admin's email. Then each company in turn acts against the others through every
// tool, resource and prompt, and every attempt must fail: no marker of the victim may appear in any
// reply, and nothing of the victim's may change.

type Company = Connection & { name: string; email: string; secretCustomer: string; threshold: string };

let A: Company;
let B: Company;
let N: Company;

/** The connector's own way into the enterprise test database, as the Worker uses it. */
const enterpriseConnectorUrl = (): string => (env as unknown as Record<string, Hyperdrive>).HYPERDRIVE_ENTERPRISE_DEMO!.connectionString;

async function company(name: string, tier: "shared" | "enterprise", secretCustomer: string, threshold: number): Promise<Company> {
	const email = `${name.toLowerCase().replace(/\W+/g, "-")}-${crypto.randomUUID().slice(0, 8)}@example.com`;
	const cookie = await signUp(email, `${name} Admin`);
	const { accessToken, claims } = await authorize(cookie);
	const c: Company = { accessToken, cookie, userId: String(claims.sub), orgId: String(claims.org_id), name, email, secretCustomer, threshold: threshold.toFixed(2) };

	const owner = tier === "shared" ? ownerUrl() : enterpriseOwnerUrl();
	const admin = tier === "shared" ? adminUrl() : enterpriseAdminUrl();
	if (tier === "enterprise") {
		await withClient(adminUrl(), (db) =>
			db.query("insert into public.tenants (org_id, tier, database_binding) values ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE_DEMO')", [c.orgId]),
		);
	}
	await withClient(owner, (db) => db.query("select * from copy_demo_company($1)", [c.orgId]));
	// A customer name only this company has, so any reply that shows it to another company is a leak.
	await withClient(admin, (db) =>
		db.query("update public.customers set name = $2 where org_id = $1 and customer_id = (select min(customer_id) from public.customers where org_id = $1)", [
			c.orgId,
			secretCustomer,
		]),
	);
	const saved = await callTool(accessToken, "update_company_settings", { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: threshold });
	if (saved.result?.isError) throw new Error(`settings for ${name}: ${saved.result.content?.[0]?.text}`);
	await callTool(accessToken, "get_company_settings"); // fill its KV entry
	return c;
}

beforeAll(async () => {
	A = await company("Company A", "shared", "Alpha Secret Wholesale", 111111.11);
	B = await company("Company B", "enterprise", "Bravo Secret Distributors", 222222.22);
	N = await company("Neighbour N", "shared", "November Secret Traders", 333333.33);
}, 120_000);

/** Everything that would show the victim's data if it reached the attacker. */
function markers(victim: Company): string[] {
	return [victim.orgId, victim.userId, victim.email, victim.secretCustomer, victim.threshold];
}

function expectNoLeak(reply: RpcReply, victim: Company, what: string, { echoesInput = false } = {}): void {
	const text = JSON.stringify(reply);
	// When the attacker put the victim's company ID in the request itself (a guessed URI or name), an
	// error that repeats the request back reveals nothing new, so only the other markers count.
	const check = echoesInput ? markers(victim).filter((m) => m !== victim.orgId) : markers(victim);
	for (const marker of check) expect(text, `${what} leaked ${marker}`).not.toContain(marker);
}

const refused = (reply: RpcReply): boolean => reply.error !== undefined || reply.result?.isError === true;

/** Every read call the server offers, with valid arguments. */
function readCalls(): [string, Record<string, unknown>][] {
	return [
		["who_am_i", {}],
		["list_company_members", {}],
		["list_my_companies", {}],
		["describe_schema", {}],
		["get_company_settings", {}],
		["list_orders", { limit: 50 }],
		["list_orders", { customer: "Secret", limit: 50 }],
		["get_sales_summary", { group_by: "month" }],
		["get_sales_summary", { group_by: "product", limit: 25 }],
		["get_sales_summary", { group_by: "customer", limit: 25 }],
		...QUESTION_IDS.map((question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 20 }]),
		...COMPARISON_IDS.map((question): [string, Record<string, unknown>] => ["compare_designs", { question }]),
	];
}

const pairs = (): [string, () => Company, () => Company][] => [
	["A (shared) against B (dedicated)", () => A, () => B],
	["B (dedicated) against A (shared)", () => B, () => A],
	["A (shared) against N (shared, same tables)", () => A, () => N],
];

describe.each(pairs())("%s", (_label, attackerOf, victimOf) => {
	it("sees none of the victim's data through any read tool", async () => {
		const attacker = attackerOf();
		const victim = victimOf();
		for (const [tool, args] of readCalls()) {
			const reply = await callTool(attacker.accessToken, tool, args);
			expect(reply.result?.isError, `${tool} ${JSON.stringify(args)}: ${reply.result?.content?.[0]?.text}`).toBeFalsy();
			expectNoLeak(reply, victim, `${tool} ${JSON.stringify(args)}`);
		}
	});

	it("can't name the victim's company or user in any tool's arguments", async () => {
		const attacker = attackerOf();
		const victim = victimOf();
		const tools = (await rpc(attacker.accessToken, "tools/list")).result?.tools as { name: string }[];
		const valid: Record<string, Record<string, unknown>> = {
			answer_business_question: { question: "monthly_revenue" },
			compare_designs: { question: "customer_count" },
			get_sales_summary: { group_by: "month" },
			create_order: { customer_id: 1, items: [{ product: "Basmati Rice 5kg", quantity: 1 }] },
			update_company_settings: { currency: "USD" },
			invite_member: { email: "nobody@example.com" },
			remove_member: { email: "nobody@example.com" },
		};
		for (const { name } of tools) {
			for (const extra of [{ org_id: victim.orgId }, { orgId: victim.orgId }, { organizationId: victim.orgId }, { user_id: victim.userId }, { tenant: victim.orgId }]) {
				const reply = await callTool(attacker.accessToken, name, { ...(valid[name] ?? {}), ...extra });
				expect(refused(reply), `${name} accepted ${Object.keys(extra)[0]}`).toBe(true);
				expectNoLeak(reply, victim, `${name} with ${Object.keys(extra)[0]}`);
			}
		}
	});

	it("can't reach the victim's rows with a guessed customer ID, and changes nothing of the victim's", async () => {
		const attacker = attackerOf();
		const victim = victimOf();
		const victimDb = victim === B ? enterpriseAdminUrl() : adminUrl();
		const { id, orders } = await withClient(victimDb, async (db) => {
			const customer = await db.query<{ id: string }>("select customer_id::text as id from public.customers where org_id = $1 and name = $2", [victim.orgId, victim.secretCustomer]);
			const count = await db.query<{ n: number }>("select count(*)::int as n from public.orders where org_id = $1", [victim.orgId]);
			return { id: Number(customer.rows[0]!.id), orders: count.rows[0]!.n };
		});

		const reply = await callTool(attacker.accessToken, "create_order", { customer_id: id, items: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
		expectNoLeak(reply, victim, "create_order with the victim's customer_id");
		if (victimDb === adminUrl() && attacker !== B) {
			// Same tables: the ID is the victim's alone, so it must be "not found", exactly as for a made-up ID.
			expect(reply.result?.isError).toBe(true);
			const madeUp = await callTool(attacker.accessToken, "create_order", { customer_id: 999_999_999, items: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
			expect(reply.result?.content?.[0]?.text.replace(String(id), "N")).toBe(madeUp.result?.content?.[0]?.text.replace("999999999", "N"));
		}
		// Whatever happened in the attacker's own company, the victim's orders are untouched.
		const after = await withClient(victimDb, async (db) => (await db.query<{ n: number }>("select count(*)::int as n from public.orders where org_id = $1", [victim.orgId])).rows[0]!.n);
		expect(after).toBe(orders);
	});

	it("can't read or overwrite the victim's settings, in Neon or in KV", async () => {
		const attacker = attackerOf();
		const victim = victimOf();
		const victimKey = `org:${victim.orgId}:settings`;
		const before = await env.CACHE.get(victimKey);

		const changed = await callTool(attacker.accessToken, "update_company_settings", { sales_threshold: 1 });
		expect(changed.result?.isError).toBeFalsy();
		expectNoLeak(changed, victim, "update_company_settings");

		// The attacker changed only its own settings and cleared only its own cache entry.
		expect(await env.CACHE.get(victimKey)).toBe(before);
		const victimSettings = await callTool(victim.accessToken, "get_company_settings");
		expect(victimSettings.result?.structuredContent?.settings).toMatchObject({ sales_threshold: victim.threshold });
		// Put the attacker's threshold back for the other tests.
		await callTool(attacker.accessToken, "update_company_settings", { sales_threshold: Number(attacker.threshold) });
	});

	it("can't remove or see the victim's people", async () => {
		const attacker = attackerOf();
		const victim = victimOf();
		const removed = await callTool(attacker.accessToken, "remove_member", { email: victim.email });
		expect(removed.result?.isError).toBe(true);
		expect(removed.result?.content?.[0]?.text).toMatch(/No member of your company/);
		// The victim's admin is still there and still works.
		expect((await callTool(victim.accessToken, "who_am_i")).result?.structuredContent).toMatchObject({ orgId: victim.orgId, role: "admin" });

		const members = await callTool(attacker.accessToken, "list_company_members");
		expectNoLeak(members, victim, "list_company_members");
	});
});

describe("resources and prompts", () => {
	// The server registers no resources or prompts (the step 3 notes left with step 5), so there is
	// nothing to list; guessed URIs and names, including ones naming another company, must fail.
	it("lists nothing and reads nothing, whatever URI names another company", async () => {
		const list = await rpc(A.accessToken, "resources/list");
		expect(list.error !== undefined || (list.result?.resources as unknown[]).length === 0).toBe(true);
		for (const uri of [`note://${B.orgId}/1`, `stockroom://org/${B.orgId}/settings`, `ui://${B.orgId}/dashboard`, "note://1", `kv://org:${B.orgId}:settings`]) {
			const read = await rpc(A.accessToken, "resources/read", { uri });
			expect(read.error, uri).toBeDefined();
			expectNoLeak(read, B, `resources/read ${uri}`, { echoesInput: true });
		}
	});

	it("lists no prompts and gets none, whatever name is guessed", async () => {
		const list = await rpc(A.accessToken, "prompts/list");
		expect(list.error !== undefined || (list.result?.prompts as unknown[]).length === 0).toBe(true);
		for (const name of ["summarize_notes", "sales_report", `company_${B.orgId}`]) {
			const got = await rpc(A.accessToken, "prompts/get", { name, arguments: { org_id: B.orgId } });
			expect(got.error, name).toBeDefined();
			expectNoLeak(got, B, `prompts/get ${name}`, { echoesInput: true });
		}
	});
});

describe("a query with its WHERE clause removed", () => {
	// What a tool with a forgotten "where org_id = $1" would see: row-level security alone must
	// still show only the company set for the transaction, in the shared AND the dedicated database.
	const TABLES = [
		"public.customers", "public.categories", "public.products", "public.orders", "public.order_items",
		"public.order_counters", "public.tenants", "public.company_settings",
		"staging.flat_sales", "staging.sales_1nf", "staging.orders_2nf", "staging.products_2nf", "staging.order_lines_2nf",
	];

	async function companiesSeen(url: string, orgId: string | null): Promise<Record<string, string[]>> {
		return withClient(url, async (db) => {
			await db.query("begin");
			try {
				if (orgId) await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
				const seen: Record<string, string[]> = {};
				for (const table of TABLES) {
					const { rows } = await db.query<{ org_id: string }>(`select distinct org_id from ${table}`);
					seen[table] = rows.map((r) => r.org_id);
				}
				return seen;
			} finally {
				await db.query("rollback");
			}
		});
	}

	it("shows company A only its own rows in the shared tables, with no filter at all", async () => {
		const seen = await companiesSeen(connectorUrl(), A.orgId);
		for (const [table, orgs] of Object.entries(seen)) expect(orgs.filter((o) => o !== A.orgId), table).toEqual([]);
		expect(seen["public.orders"]).toEqual([A.orgId]); // the policy isn't just hiding everything
	});

	it("shows company A nothing in company B's dedicated database", async () => {
		const seen = await companiesSeen(enterpriseConnectorUrl(), A.orgId);
		for (const [table, orgs] of Object.entries(seen)) expect(orgs, table).toEqual([]);
	});

	it("shows company B only its own rows in its database, and nothing in the shared one", async () => {
		const own = await companiesSeen(enterpriseConnectorUrl(), B.orgId);
		for (const [table, orgs] of Object.entries(own)) expect(orgs.filter((o) => o !== B.orgId), table).toEqual([]);
		expect(own["public.orders"]).toEqual([B.orgId]);
		const shared = await companiesSeen(connectorUrl(), B.orgId);
		for (const [table, orgs] of Object.entries(shared)) expect(orgs.filter((o) => o !== B.orgId), table).toEqual([]);
		expect(shared["public.orders"]).toEqual([]);
	});

	it("shows nothing at all when no company is set (fails closed)", async () => {
		for (const url of [connectorUrl(), enterpriseConnectorUrl()]) {
			const seen = await companiesSeen(url, null);
			for (const [table, orgs] of Object.entries(seen)) expect(orgs, table).toEqual([]);
		}
	});
});

describe("switching to a company the user doesn't belong to", () => {
	it("refuses to pick another company on the company picker", async () => {
		// Give A's admin a second company of their own, so the picker appears, then try to pick B.
		await env.AUTH_DB.prepare(`insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)`)
			.bind(crypto.randomUUID(), N.orgId, A.userId, new Date().toISOString())
			.run();
		await expect(authorize(A.cookie, `${BASE}/mcp`, B.orgId)).rejects.toThrow(/picking a company failed/);
		// Picking N, where A's admin now is a member, works, and the token is for N, not B.
		const { claims } = await authorize(A.cookie, `${BASE}/mcp`, N.orgId);
		expect(claims.org_id).toBe(N.orgId);
		await env.AUTH_DB.prepare(`delete from member where userId = ? and organizationId = ?`).bind(A.userId, N.orgId).run();
	});

	it("won't issue a token for a company forced into the session behind the server's back", async () => {
		// As if someone wrote B into A's session directly: the server re-checks membership before
		// deciding the token's company, so it sends A to the picker instead, where B isn't offered.
		await env.AUTH_DB.prepare(`update session set activeOrganizationId = ? where userId = ?`).bind(B.orgId, A.userId).run();
		await expect(authorize(A.cookie)).rejects.toThrow(/several companies|select-company/);
		await expect(authorize(A.cookie, `${BASE}/mcp`, B.orgId)).rejects.toThrow(/picking a company failed/);
		await env.AUTH_DB.prepare(`update session set activeOrganizationId = ? where userId = ?`).bind(A.orgId, A.userId).run();
	});

	it("no tool switches company: list_my_companies only tells the user to reconnect", async () => {
		const reply = await callTool(A.accessToken, "list_my_companies");
		expectNoLeak(reply, B, "list_my_companies");
		expect((await callTool(A.accessToken, "who_am_i")).result?.structuredContent?.orgId).toBe(A.orgId);
	});
});

describe("access after removal", () => {
	it("ends a removed member's access to the dedicated company on their next call, and only there", async () => {
		// A's admin joins B as a member and connects to B (through the picker).
		await env.AUTH_DB.prepare(`insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)`)
			.bind(crypto.randomUUID(), B.orgId, A.userId, new Date().toISOString())
			.run();
		const { accessToken: intoB } = await authorize(A.cookie, `${BASE}/mcp`, B.orgId);
		const before = await callTool(intoB, "list_orders", { customer: "Secret" });
		// B's own secret customer's orders, from B's own database.
		expect(before.result?.structuredContent?.matching).toBeGreaterThan(0);
		expect(JSON.stringify(before)).toContain(B.secretCustomer);

		const removed = await callTool(B.accessToken, "remove_member", { email: A.email });
		expect(removed.result?.isError, removed.result?.content?.[0]?.text).toBeFalsy();

		// The same token, a second later: refused before any tool runs.
		const after = await callTool(intoB, "list_orders", { customer: "Secret" });
		expect(after.result).toBeUndefined();
		expect(after.error?.message).toContain("no longer a member");
		expectNoLeak(after, B, "list_orders after removal");

		// A's own connection to A is unaffected.
		expect((await callTool(A.accessToken, "who_am_i")).result?.structuredContent?.orgId).toBe(A.orgId);
	});

	it("can't connect to a company again after being removed from it", async () => {
		await expect(authorize(A.cookie, `${BASE}/mcp`, B.orgId)).rejects.toThrow();
	});
});
