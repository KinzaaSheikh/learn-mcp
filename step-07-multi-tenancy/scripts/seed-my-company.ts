// Copies the demo company's sales into YOUR company, so your signed-in account sees data.
//
//   npm run seed -- <your org id>
//   npm run seed -- <org id> HYPERDRIVE_ENTERPRISE_DEMO    into that enterprise company's own
//       database (DATABASE_URL_HYPERDRIVE_ENTERPRISE_DEMO from .dev.vars), not the shared one
//
// Find your org id by connecting the server in Claude or ChatGPT and asking it to run
// who_am_i. It uses DATABASE_URL from .dev.vars (your dev branch); to seed the step-07
// branch instead, run it with that branch's DATABASE_URL set in your own terminal.
// Safe to run twice: rows that were already copied are skipped.
// Row-level security (migration 0008): copy_demo_company sets the company itself, the demo
// company to read and yours to write, each with set_config('app.tenant_id', ..., true).
import pg from "pg";

const orgId = process.argv[2];
const binding = process.argv[3];
if (binding && !/^HYPERDRIVE_[A-Z0-9_]+$/.test(binding)) {
	console.error(`${binding} isn't a dedicated database's binding name (HYPERDRIVE_<NAME>).`);
	process.exit(1);
}
const databaseUrl = binding ? process.env[`DATABASE_URL_${binding}`] : process.env.DATABASE_URL;
if (!orgId || !databaseUrl) {
	console.error("Usage: npm run seed -- <your org id> [HYPERDRIVE_<NAME>]");
	console.error("DATABASE_URL (or DATABASE_URL_<binding> for a dedicated database) comes from .dev.vars.");
	process.exit(1);
}

const client = new pg.Client({ connectionString: databaseUrl });
client.on("error", (error) => console.error("connection error:", error.message));
await client.connect();
try {
	// The org id is passed as a parameter ($1), never pasted into the SQL text, so no value
	// can change what the statement does.
	const { rows } = await client.query("select * from public.copy_demo_company($1)", [orgId]);
	console.log(`Your company (${orgId}) now has:`);
	console.table(rows);
} catch (error) {
	console.error((error as Error).message);
	process.exitCode = 1;
} finally {
	await client.end();
}
