// Creates and drops the Postgres database a test run owns. This file runs in Node (from
// vitest.config.ts and test/global-setup.ts), not in the Workers runtime.
//
// By default it uses the local Postgres that `npm run db:test:start` runs in Docker. To use
// another server you own (for example a Neon branch made for this run), set TEST_POSTGRES_URL
// to a connection string for a role that may create databases.
import pg from "pg";
import { migrate, readMigrations } from "../scripts/migrate.ts";

const SERVER_URL = process.env.TEST_POSTGRES_URL ?? "postgres://postgres:postgres@localhost:54329/postgres";

/** Points a connection string at another database on the same server. */
function onDatabase(url: string, database: string): string {
	const parsed = new URL(url);
	parsed.pathname = `/${database}`;
	return parsed.toString();
}

async function onServer<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
	const client = new pg.Client({ connectionString: SERVER_URL });
	try {
		await client.connect();
	} catch (error) {
		throw new Error(
			`Can't reach the test Postgres server (${(error as Error).message}). Start Docker Desktop, then run npm run db:test:start once.`,
		);
	}
	try {
		return await work(client);
	} finally {
		await client.end();
	}
}

// Passwords for the throwaway test server only. Never used anywhere else.
const TEST_CONNECTOR_PASSWORD = "test-only-connector-password";
const TEST_OWNER_PASSWORD = "test-only-owner-password";

/** The same database, as another role. */
function as(url: string, role: string, password: string): string {
	const parsed = new URL(url);
	parsed.username = role;
	parsed.password = password;
	return parsed.toString();
}

export type TestDatabase = {
	/**
	 * learn_mcp_owner: owns the database and its tables and runs the migrations, like
	 * neondb_owner. Unlike neondb_owner it has no BYPASSRLS, so FORCE ROW LEVEL SECURITY binds
	 * it, and the tests prove that the owner's scripts (copy_demo_company) set the company.
	 */
	ownerUrl: string;
	/** stockroom_app: what the Worker reaches through the HYPERDRIVE binding. */
	connectorUrl: string;
	/**
	 * The server's superuser, which skips row-level security. Only for test setup and for
	 * test/query-scope.test.ts, which runs the tools' queries with no policies to hide behind.
	 */
	adminUrl: string;
};

function urls(name: string): TestDatabase {
	const adminUrl = onDatabase(SERVER_URL, name);
	return {
		adminUrl,
		ownerUrl: as(adminUrl, "learn_mcp_owner", TEST_OWNER_PASSWORD),
		connectorUrl: as(adminUrl, "stockroom_app", TEST_CONNECTOR_PASSWORD),
	};
}

/**
 * Makes a fresh, empty database named learn_mcp_test_<time> (or learn_mcp_test_<time>_enterprise
 * for the dedicated database of the test enterprise company), owned by learn_mcp_owner, applies
 * every migration as that owner, lets the connector role log in, and returns the URLs. Both
 * databases get the same migrations, like the shared and dedicated databases on Neon.
 */
export async function createTestDatabase(kind: "shared" | "enterprise" = "shared"): Promise<TestDatabase> {
	const key = kind === "shared" ? "TEST_DATABASE_NAME" : "TEST_DATABASE_NAME_ENTERPRISE";
	// Created once per run, so reuse it if vitest.config.ts is evaluated twice in the same process.
	if (process.env[key]) return urls(process.env[key]!);
	const name = `learn_mcp_test_${Date.now()}${kind === "shared" ? "" : "_enterprise"}`;
	await onServer(async (client) => {
		// Roles belong to the whole server, so they may exist from an earlier run.
		await client.query(`do $$ begin
			if not exists (select 1 from pg_roles where rolname = 'learn_mcp_owner') then
				create role learn_mcp_owner login createrole nobypassrls password '${TEST_OWNER_PASSWORD}';
			end if;
		end $$`);
		await client.query(`create database ${name} owner learn_mcp_owner`);
	});
	process.env[key] = name;
	const database = urls(name);
	await migrate(database.ownerUrl, await readMigrations());
	// 0006 creates the role without login, as on Neon; npm run db:connector does this step there.
	await onServer((client) => client.query(`alter role stockroom_app login password '${TEST_CONNECTOR_PASSWORD}'`));
	return database;
}

/** Drops this run's databases. */
export async function dropTestDatabase(): Promise<void> {
	for (const name of [process.env.TEST_DATABASE_NAME, process.env.TEST_DATABASE_NAME_ENTERPRISE]) {
		if (!name) continue;
		// with (force) closes any connection a test left open, so the drop can't hang.
		await onServer((client) => client.query(`drop database if exists ${name} with (force)`));
	}
}
