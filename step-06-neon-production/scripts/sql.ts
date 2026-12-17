// Runs a .sql file against your dev branch one statement at a time and prints each result,
// so you can watch what every statement does. A failing statement is printed and the run
// goes on, because some demos fail on purpose.
//
//   npm run sql -- db/demo/anomalies.sql               as the demo company
//   npm run sql -- db/demo/anomalies.sql <org id>      as another company
//
// Since migration 0008, row-level security shows every role only the company set with
// app.tenant_id (and FORCE includes the owner, unless it has BYPASSRLS), so this sets one
// first. It sets it for the whole session, not per transaction like forTenant(), because the
// demo files run their own BEGIN ... ROLLBACK blocks; that is safe here and nowhere else: this
// is one script's own direct connection, never shared, and closed when the script ends.
//
// For learning and exploring only: it splits statements on a ";" at the end of a line, which
// is fine for the demo files here but not a general SQL parser. Schema changes go in
// db/migrations/ and run with npm run migrate.
import { readFile } from "node:fs/promises";
import pg from "pg";

const file = process.argv[2];
const orgId = process.argv[3] ?? "org_demo_stockroom";
const databaseUrl = process.env.DATABASE_URL;
if (!file || !databaseUrl) {
	console.error("Usage: npm run sql -- <file.sql> [org id]   (DATABASE_URL comes from .dev.vars)");
	process.exit(1);
}

const statements = (await readFile(file, "utf8"))
	.split(/;\s*$/m)
	.map((chunk) => chunk.replace(/^\s*--.*$/gm, "").trim())
	.filter(Boolean);

const client = new pg.Client({ connectionString: databaseUrl });
client.on("error", (error) => console.error("connection error:", error.message));
await client.connect();
try {
	await client.query("select set_config('app.tenant_id', $1, false)", [orgId]);
	for (const sql of statements) {
		console.log(`\n> ${sql.replace(/\s+/g, " ")}`);
		try {
			const result = await client.query(sql);
			if (result.rows.length > 0) console.table(result.rows);
			else console.log(`${result.command} ${result.rowCount ?? ""}`.trim());
		} catch (error) {
			console.log(`ERROR: ${(error as Error).message}`);
		}
	}
} finally {
	await client.end();
}
