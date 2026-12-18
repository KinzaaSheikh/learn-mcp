/// <reference types="vite/client" />
import { beforeAll, describe, expect, it } from "vitest";
import { withClient } from "../src/db/client";
import { adminUrl, connectorUrl, enterpriseAdminUrl, enterpriseOwnerUrl, ownerUrl } from "./helpers/db";
import { callTool } from "./helpers/mcp";
import { type Connection, connectNewUser } from "./helpers/oauth";

// The tenant router (step 7, prompt 4): a shared-tier company's queries reach the shared
// database, an enterprise company's reach its own database through its own Hyperdrive binding
// (HYPERDRIVE_ENTERPRISE_DEMO in vitest.config.ts), and no tool knows which.

/** Puts a company on a tier by writing its tenants row in the shared database, as an operator would. */
async function setTier(orgId: string, tier: "shared" | "enterprise", binding: string | null): Promise<void> {
	await withClient(adminUrl(), async (client) => {
		await client.query("delete from public.tenants where org_id = $1", [orgId]);
		if (tier === "enterprise") {
			await client.query("insert into public.tenants (org_id, tier, database_binding) values ($1, 'enterprise', $2)", [orgId, binding]);
		}
	});
}

/** How many orders a company has in one database, counted as the superuser (no policies). */
async function ordersIn(url: string, orgId: string): Promise<number> {
	return withClient(url, async (client) => {
		const { rows } = await client.query<{ n: number }>("select count(*)::int as n from public.orders where org_id = $1", [orgId]);
		return rows[0]!.n;
	});
}

let sharedCo: Connection;
let enterpriseCo: Connection;

beforeAll(async () => {
	sharedCo = await connectNewUser("Shared Co");
	enterpriseCo = await connectNewUser("Enterprise Co");
	await setTier(enterpriseCo.orgId, "enterprise", "HYPERDRIVE_ENTERPRISE_DEMO");
	// Each company's data goes only where it belongs: the shared company's into the shared
	// database, the enterprise company's into its own.
	await withClient(ownerUrl(), (client) => client.query("select * from copy_demo_company($1)", [sharedCo.orgId]));
	await withClient(enterpriseOwnerUrl(), (client) => client.query("select * from copy_demo_company($1)", [enterpriseCo.orgId]));
});

describe("routing", () => {
	it("serves the enterprise company from its own database, and it has no rows in the shared one", async () => {
		const reply = await callTool(enterpriseCo.accessToken, "list_orders", { limit: 5 });
		expect(reply.result?.isError, reply.result?.content?.[0]?.text).toBeFalsy();
		expect(reply.result?.structuredContent?.matching).toBe(245);
		expect(await ordersIn(adminUrl(), enterpriseCo.orgId)).toBe(0);
		expect(await ordersIn(enterpriseAdminUrl(), enterpriseCo.orgId)).toBe(245);
	});

	it("serves the shared company from the shared database, and it has no rows in the dedicated one", async () => {
		const reply = await callTool(sharedCo.accessToken, "list_orders", { limit: 5 });
		expect(reply.result?.structuredContent?.matching).toBe(245);
		expect(await ordersIn(enterpriseAdminUrl(), sharedCo.orgId)).toBe(0);
	});

	it("writes an enterprise company's new order to its own database only", async () => {
		const customers = await callTool(enterpriseCo.accessToken, "list_orders", { limit: 1 });
		const customerId = (customers.result?.structuredContent?.orders as { customer_id: number }[])[0]!.customer_id;
		const created = await callTool(enterpriseCo.accessToken, "create_order", {
			customer_id: customerId,
			order_date: "2026-12-17",
			items: [{ product: "Basmati Rice 5kg", quantity: 1 }],
		});
		expect(created.result?.isError, created.result?.content?.[0]?.text).toBeFalsy();
		expect(await ordersIn(enterpriseAdminUrl(), enterpriseCo.orgId)).toBe(246);
		expect(await ordersIn(adminUrl(), enterpriseCo.orgId)).toBe(0);
	});

	it("gives every tool the same answer shape on both tiers, without saying which tier", async () => {
		const shared = await callTool(sharedCo.accessToken, "who_am_i");
		const enterprise = await callTool(enterpriseCo.accessToken, "who_am_i");
		expect(Object.keys(enterprise.result?.structuredContent ?? {}).sort()).toEqual(Object.keys(shared.result?.structuredContent ?? {}).sort());
		expect(JSON.stringify(enterprise)).not.toMatch(/enterprise|HYPERDRIVE|tier/i);
	});

	it("fails closed when a company's database binding doesn't exist, never falling back to the shared database", async () => {
		const lost = await connectNewUser("Lost Co");
		// Data in the shared database, then a tenants row pointing at a binding this Worker lacks.
		await withClient(ownerUrl(), (client) => client.query("select * from copy_demo_company($1)", [lost.orgId]));
		await setTier(lost.orgId, "enterprise", "HYPERDRIVE_DOES_NOT_EXIST");

		const reply = await callTool(lost.accessToken, "list_orders", { limit: 5 });
		expect(reply.result?.structuredContent).toBeUndefined();
		expect(reply.error ?? reply.result?.isError).toBeTruthy();
		expect(JSON.stringify(reply)).not.toContain("HYPERDRIVE_DOES_NOT_EXIST");
	});

	it("applies a tier change on the company's next request", async () => {
		const mover = await connectNewUser("Mover Co");
		await withClient(enterpriseOwnerUrl(), (client) => client.query("select * from copy_demo_company($1)", [mover.orgId]));
		const before = await callTool(mover.accessToken, "list_orders", {});
		expect(before.result?.structuredContent?.matching).toBe(0);

		await setTier(mover.orgId, "enterprise", "HYPERDRIVE_ENTERPRISE_DEMO");
		const after = await callTool(mover.accessToken, "list_orders", {});
		expect(after.result?.structuredContent?.matching).toBe(245);
	});
});

describe("the tenants table", () => {
	it("shows the connector only its own company's row", async () => {
		const seen = await withClient(connectorUrl(), async (client) => {
			await client.query("begin");
			await client.query("select set_config('app.tenant_id', $1, true)", [sharedCo.orgId]);
			const { rows } = await client.query("select org_id from public.tenants where org_id = $1", [enterpriseCo.orgId]);
			await client.query("rollback");
			return rows;
		});
		expect(seen).toEqual([]);
	});

	it("can't be written by the connector", async () => {
		const attempt = withClient(connectorUrl(), async (client) => {
			await client.query("begin");
			await client.query("select set_config('app.tenant_id', $1, true)", [sharedCo.orgId]);
			try {
				await client.query("insert into public.tenants (org_id, tier, database_binding) values ($1, 'enterprise', 'HYPERDRIVE_X')", [sharedCo.orgId]);
			} finally {
				await client.query("rollback");
			}
		});
		await expect(attempt).rejects.toThrow(/permission denied/);
	});

	it("refuses a tier and binding that don't match", async () => {
		const attempt = withClient(adminUrl(), (client) =>
			client.query("insert into public.tenants (org_id, tier, database_binding) values ('org_bad', 'shared', 'HYPERDRIVE_X')"),
		);
		await expect(attempt).rejects.toThrow(/tenants_binding_matches_tier/);
	});
});

describe("every tenant database runs the same migrations", () => {
	it("has the same applied migrations, with the same checksums, in the shared and dedicated databases", async () => {
		const applied = (url: string) =>
			withClient(url, async (client) => (await client.query("select name, checksum from public.schema_migrations order by name")).rows);
		const shared = await applied(adminUrl());
		expect(shared.length).toBeGreaterThanOrEqual(10);
		expect(await applied(enterpriseAdminUrl())).toEqual(shared);
	});
});

describe("no tool knows which tier it is on", () => {
	// The tools' source, read at build time: none may mention the tier, a binding or the router.
	const sources = import.meta.glob("../src/tools/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

	it("finds the tool files", () => {
		expect(Object.keys(sources).length).toBeGreaterThanOrEqual(8);
	});

	it.each(Object.entries(sources))("%s uses only forTenant(getTenant()) to reach the database", (_file, source) => {
		expect(source).not.toMatch(/\btier\b|HYPERDRIVE|databaseBinding|tenant\/router|db\/client|from "pg"/);
	});
});
