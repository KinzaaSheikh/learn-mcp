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

/** Makes a fresh, empty database named learn_mcp_test_<time>, applies every migration, and returns its URL. */
export async function createTestDatabase(): Promise<string> {
	// Created once per run, so reuse it if vitest.config.ts is evaluated twice in the same process.
	if (process.env.TEST_DATABASE_NAME) return onDatabase(SERVER_URL, process.env.TEST_DATABASE_NAME);
	const name = `learn_mcp_test_${Date.now()}`;
	await onServer((client) => client.query(`create database ${name}`));
	process.env.TEST_DATABASE_NAME = name;
	const url = onDatabase(SERVER_URL, name);
	await migrate(url, await readMigrations());
	return url;
}

/** Drops this run's database. */
export async function dropTestDatabase(): Promise<void> {
	const name = process.env.TEST_DATABASE_NAME;
	if (!name) return;
	// with (force) closes any connection a test left open, so the drop can't hang.
	await onServer((client) => client.query(`drop database if exists ${name} with (force)`));
}
