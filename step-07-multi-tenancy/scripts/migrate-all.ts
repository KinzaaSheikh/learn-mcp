// Applies db/migrations/ to EVERY tenant database: the shared one, then each enterprise
// company's own database, in that order, stopping at the first failure.
//
//   npm run migrate:all                              your dev databases, from .dev.vars
//   npm run migrate:all -- .env.production-owners    the production databases, from that file
//
// The databases are the owner connection strings in the environment:
//   DATABASE_URL                  the shared database (every shared-tier company)
//   DATABASE_URL_HYPERDRIVE_<X>   the dedicated database behind the Worker's HYPERDRIVE_<X> binding
// Name each dedicated one after its binding, so it is clear which company's database it is,
// and add a line for every enterprise company you create (TENANCY.md).
//
// Every database gets the same numbered files, so they can never drift apart, and each keeps
// its own record in public.schema_migrations, so a database that missed a run catches up on
// the next one. It runs in Node, as the owner, never from the Worker.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { migrate, readMigrations } from "./migrate.ts";

export type TenantDatabase = { name: string; url: string };

/** The shared database first, then each DATABASE_URL_HYPERDRIVE_* in name order. */
export function tenantDatabases(environment: Record<string, string | undefined>): TenantDatabase[] {
	const shared = environment.DATABASE_URL;
	if (!shared) throw new Error("DATABASE_URL (the shared database) is not set.");
	const dedicated = Object.keys(environment)
		.filter((key) => /^DATABASE_URL_HYPERDRIVE_[A-Z0-9_]+$/.test(key) && environment[key])
		.sort()
		.map((key) => ({ name: key.slice("DATABASE_URL_".length), url: environment[key]! }));
	return [{ name: "HYPERDRIVE (shared)", url: shared }, ...dedicated];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	const envFile = process.argv[2];
	if (envFile) {
		if (!existsSync(envFile)) {
			console.error(`${envFile} doesn't exist.`);
			process.exit(1);
		}
		// The file's values win over .dev.vars, so a production run never touches a dev database.
		for (const key of Object.keys(process.env)) if (key.startsWith("DATABASE_URL")) delete process.env[key];
		process.loadEnvFile(envFile);
	}
	try {
		const migrations = await readMigrations();
		const databases = tenantDatabases(process.env);
		for (const database of databases) {
			// The host's first label only (the Neon endpoint), never the password or full string.
			const host = new URL(database.url).hostname.split(".")[0];
			console.log(`\n${database.name} (${host}):`);
			await migrate(database.url, migrations, (line) => console.log(`  ${line}`));
		}
		console.log(`\nAll ${databases.length} tenant databases are up to date.`);
	} catch (error) {
		console.error((error as Error).message);
		console.error("Stopped. The databases before this one are migrated; fix the problem and run it again.");
		process.exit(1);
	}
}
