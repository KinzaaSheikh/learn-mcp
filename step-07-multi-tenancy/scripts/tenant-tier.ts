// Puts a company on a tier: an operator's job, run by you as the owner, never by a tool.
//
//   npm run tenant:tier -- <org id> enterprise HYPERDRIVE_ENTERPRISE_DEMO
//   npm run tenant:tier -- <org id> shared
//
// It writes the company's row in public.tenants in the SHARED database (DATABASE_URL), which
// is where the tenant router looks. To change production, run it with the production
// owners file in your own terminal:
//   node --env-file=.env.production-owners scripts/tenant-tier.ts <org id> enterprise HYPERDRIVE_X
//
// It moves no data. Before moving a company that already has data, copy its rows to the new
// database (or seed it: npm run seed -- <org id> HYPERDRIVE_X), check them, then switch.
import pg from "pg";

const [orgId, tier, binding] = process.argv.slice(2);
const databaseUrl = process.env.DATABASE_URL;
const valid = orgId && databaseUrl && (tier === "shared" ? !binding : tier === "enterprise" && binding && /^HYPERDRIVE_[A-Z0-9_]+$/.test(binding));
if (!valid) {
	console.error("Usage: npm run tenant:tier -- <org id> enterprise HYPERDRIVE_<NAME>");
	console.error("       npm run tenant:tier -- <org id> shared");
	process.exit(1);
}

const client = new pg.Client({ connectionString: databaseUrl });
client.on("error", (error) => console.error("connection error:", error.message));
await client.connect();
try {
	await client.query("begin");
	// Row-level security is forced on public.tenants, so set the company, as every caller does.
	await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
	if (tier === "shared") {
		// Shared is the default: no row at all.
		await client.query("delete from public.tenants where org_id = $1", [orgId]);
	} else {
		await client.query(
			`insert into public.tenants (org_id, tier, database_binding) values ($1, 'enterprise', $2)
			on conflict (org_id) do update set tier = excluded.tier, database_binding = excluded.database_binding, updated_at = now()`,
			[orgId, binding],
		);
	}
	await client.query("commit");
	console.log(tier === "shared" ? `${orgId} is on the shared tier.` : `${orgId} is on the enterprise tier, through the ${binding} binding.`);
	console.log("It applies from the company's next request.");
} catch (error) {
	await client.query("rollback").catch(() => {});
	console.error((error as Error).message);
	process.exitCode = 1;
} finally {
	await client.end();
}
