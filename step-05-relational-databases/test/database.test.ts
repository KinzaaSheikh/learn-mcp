import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withClient } from "../src/db/client";

// These run inside the Workers runtime against this run's real Postgres database,
// through the same withClient() helper the tools will use.
describe("the business database", () => {
	it("connects from the Worker and runs a query", async () => {
		const value = await withClient(env.DATABASE_URL, async (client) => (await client.query<{ one: number }>("select 1 as one")).rows[0]?.one);
		expect(value).toBe(1);
	});

	it("has been migrated: schema_migrations exists", async () => {
		const exists = await withClient(env.DATABASE_URL, async (client) => {
			const { rows } = await client.query<{ name: string | null }>("select to_regclass('public.schema_migrations')::text as name");
			return rows[0]?.name;
		});
		expect(exists).toBe("schema_migrations");
	});

	it("fails loudly on a wrong SQL statement, which a mock could never catch", async () => {
		await expect(withClient(env.DATABASE_URL, (client) => client.query("selec 1"))).rejects.toThrow(/syntax error/);
	});

	it("closes the connection even when the work fails", async () => {
		let pid = 0;
		await withClient(env.DATABASE_URL, async (client) => {
			const { rows } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
			pid = rows[0]!.pid;
			throw new Error("the tool's work failed");
		}).catch(() => {});
		expect(pid).toBeGreaterThan(0);
		const stillOpen = await withClient(env.DATABASE_URL, async (client) => {
			const { rows } = await client.query("select 1 from pg_stat_activity where pid = $1", [pid]);
			return rows.length;
		});
		expect(stillOpen).toBe(0);
	});
});
