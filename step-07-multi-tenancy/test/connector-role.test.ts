import { describe, expect, it } from "vitest";
import { withClient } from "../src/db/client";
import { connectorUrl } from "./helpers/db";

// The Worker reaches Postgres only as stockroom_app (migration 0006). These tests connect the
// way the tools do, through the HYPERDRIVE binding, and prove the role is least-privilege.
describe("the connector role", () => {
	it("is stockroom_app, and can't bypass row-level security", async () => {
		const role = await withClient(connectorUrl(), async (client) => {
			const { rows } = await client.query<{ rolname: string; rolbypassrls: boolean; rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean }>(
				"select rolname, rolbypassrls, rolsuper, rolcreaterole, rolcreatedb from pg_roles where rolname = current_user",
			);
			return rows[0];
		});
		// BYPASSRLS would make every row-level security policy silently not apply to the Worker.
		expect(role).toEqual({ rolname: "stockroom_app", rolbypassrls: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false });
	});

	it("owns no table, so FORCE is not what keeps it inside the policies", async () => {
		const owned = await withClient(connectorUrl(), async (client) => {
			const { rows } = await client.query<{ n: number }>(
				"select count(*)::int as n from pg_class c join pg_roles r on r.oid = c.relowner where r.rolname = current_user",
			);
			return rows[0]?.n;
		});
		expect(owned).toBe(0);
	});

	it("can read and write business rows", async () => {
		const rights = await withClient(connectorUrl(), async (client) => {
			const { rows } = await client.query<{ sel: boolean; ins: boolean; upd: boolean }>(
				`select has_table_privilege('public.orders', 'select') as sel,
					has_table_privilege('public.orders', 'insert') as ins,
					has_table_privilege('public.orders', 'update') as upd`,
			);
			return rows[0];
		});
		expect(rights).toEqual({ sel: true, ins: true, upd: true });
	});

	// Each of these must be refused. TRUNCATE matters most: row-level security doesn't apply to it.
	it.each([
		["create a table", "create table public.not_allowed (a int)"],
		["change a table", "alter table public.orders add column not_allowed int"],
		["drop a table", "drop table public.order_items"],
		["truncate a table", "truncate public.orders"],
		["delete rows", "delete from public.orders where false"],
		["read the migration history", "select * from public.schema_migrations"],
		["write the practice tables", "delete from staging.flat_sales where false"],
		["run the owner's seeding function", "select * from public.copy_demo_company('org_someone')"],
	])("can't %s", async (_what, sql) => {
		await expect(withClient(connectorUrl(), (client) => client.query(sql))).rejects.toThrow(/permission denied|must be owner/);
	});
});
