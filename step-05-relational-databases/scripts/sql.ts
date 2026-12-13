// Runs a .sql file against your dev branch one statement at a time and prints each result,
// so you can watch what every statement does. A failing statement is printed and the run
// goes on, because some demos fail on purpose.
//
//   npm run sql -- db/demo/anomalies.sql
//
// For learning and exploring only: it splits statements on a ";" at the end of a line, which
// is fine for the demo files here but not a general SQL parser. Schema changes go in
// db/migrations/ and run with npm run migrate.
import { readFile } from "node:fs/promises";
import pg from "pg";

const file = process.argv[2];
const databaseUrl = process.env.DATABASE_URL;
if (!file || !databaseUrl) {
	console.error("Usage: npm run sql -- <file.sql>   (DATABASE_URL comes from .dev.vars)");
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
