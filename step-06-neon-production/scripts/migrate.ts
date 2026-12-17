// Applies the numbered SQL files in db/migrations/ to a Postgres database, in order, once each.
//
//   npm run migrate              uses DATABASE_URL from .dev.vars (your Neon dev branch)
//   DATABASE_URL=... npm run migrate   uses that database instead
//
// It runs in Node, not in the Worker: migrations are a deploy-time job you run on purpose,
// never something a tool call could trigger. Node runs this .ts file directly (type stripping,
// on by default since Node 24), so there is no build step.
//
// How it works, in four rules:
// 1. Files are named NNNN_description.sql and run in name order.
// 2. Each file runs inside its own transaction: it either fully applies or not at all.
// 3. Each applied file is recorded in public.schema_migrations, with a checksum of its SQL,
//    so running the command again applies only the new files.
// 4. If an applied file was edited afterwards, the checksums differ and the runner stops:
//    a migration that already ran is history, so a change goes in a new numbered file.
//
// From migration 0008, every business table has FORCE ROW LEVEL SECURITY. Schema changes are
// unaffected, but a migration that READS OR WRITES business rows sees only the company set
// with set_config('app.tenant_id', ..., true) in its transaction, so a data migration loops
// over the companies and sets each in turn (as copy_demo_company does), rather than relying
// on the owner seeing everything. On Neon, neondb_owner has BYPASSRLS and would see every
// row anyway; don't write migrations that depend on it.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");
const NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

export type Migration = { name: string; sql: string; checksum: string };

/** Reads every migration file, sorted by name, and checks the names follow the pattern. */
export async function readMigrations(dir = MIGRATIONS_DIR): Promise<Migration[]> {
	const files = (await readdir(dir)).filter((file) => file.endsWith(".sql")).sort();
	const migrations: Migration[] = [];
	for (const name of files) {
		if (!NAME.test(name)) throw new Error(`${name}: migration files must be named like 0001_create_customers.sql`);
		const sql = await readFile(join(dir, name), "utf8");
		migrations.push({ name, sql, checksum: createHash("sha256").update(sql).digest("hex") });
	}
	return migrations;
}

/** Applies every migration that hasn't run yet. Returns the names it applied. */
export async function migrate(databaseUrl: string, migrations: Migration[], log: (line: string) => void = () => {}): Promise<string[]> {
	const client = new pg.Client({ connectionString: databaseUrl });
	client.on("error", (error) => log(`connection error: ${error.message}`));
	await client.connect();
	try {
		// One runner at a time: a second `npm run migrate` waits here instead of racing the first.
		await client.query("select pg_advisory_lock(hashtext('learn-mcp-migrations'))");
		await client.query(`
			create table if not exists public.schema_migrations (
				name text primary key,
				checksum text not null,
				applied_at timestamptz not null default now()
			)`);
		const { rows } = await client.query<{ name: string; checksum: string }>("select name, checksum from public.schema_migrations");
		const applied = new Map(rows.map((row) => [row.name, row.checksum]));

		for (const name of applied.keys()) {
			if (!migrations.some((m) => m.name === name)) throw new Error(`${name} was applied to this database but its file is missing.`);
		}

		const ran: string[] = [];
		for (const migration of migrations) {
			const checksum = applied.get(migration.name);
			if (checksum === migration.checksum) continue;
			if (checksum !== undefined) {
				throw new Error(`${migration.name} was edited after it was applied. Undo the edit and put the change in a new migration file.`);
			}
			await client.query("begin");
			try {
				await client.query(migration.sql);
				await client.query("insert into public.schema_migrations (name, checksum) values ($1, $2)", [migration.name, migration.checksum]);
				await client.query("commit");
			} catch (error) {
				await client.query("rollback");
				throw new Error(`${migration.name} failed and was rolled back: ${(error as Error).message}`);
			}
			log(`applied ${migration.name}`);
			ran.push(migration.name);
		}
		if (ran.length === 0) log("nothing to apply: the database is up to date");
		return ran;
	} finally {
		await client.end();
	}
}

// Run from the command line (npm run migrate), not when the tests import this file.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	const databaseUrl = process.env.DATABASE_URL;
	if (!databaseUrl) {
		console.error("DATABASE_URL is not set. Add it to .dev.vars (your Neon dev branch's connection string).");
		process.exit(1);
	}
	try {
		await migrate(databaseUrl, await readMigrations(), console.log);
	} catch (error) {
		console.error((error as Error).message);
		process.exit(1);
	}
}
