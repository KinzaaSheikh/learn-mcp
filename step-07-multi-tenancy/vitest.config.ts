import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { createTestDatabase } from "./test/postgres.ts";

// Runs the tests inside the real Workers runtime (workerd), using the same
// cloudflare.config.ts as `npm run dev` (config: true), so the test exercises the deployed code path.
export default defineConfig(async () => {
	// Read the auth migrations in Node, so test/setup.ts can apply them to the test copy of D1.
	const migrations = await readD1Migrations("./migrations");
	// A brand-new Postgres database that this test run owns, with every migration in
	// db/migrations/ applied. test/global-setup.ts drops it when the run ends. Real Postgres,
	// not a mock, so a wrong SQL statement fails the tests.
	const database = await createTestDatabase();
	// A second database, for a test company on the enterprise tier: same migrations, its own
	// Hyperdrive binding, as on Neon (TENANCY.md).
	const enterprise = await createTestDatabase("enterprise");
	return {
		plugins: [
			cloudflareTest({
				config: true,
				miniflare: {
					bindings: {
						TEST_MIGRATIONS: migrations,
						// A test-only secret, so the tests never depend on your .dev.vars or a real secret.
						BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
						// The owner's connection, for test setup only (seeding a company, reading the
						// catalog), the way scripts/ use the owner role. The Worker's code never sees it.
						TEST_OWNER_DATABASE_URL: database.ownerUrl,
						// The superuser, which skips row-level security: test setup and the query check only.
						TEST_ADMIN_DATABASE_URL: database.adminUrl,
						// The same two ways into the enterprise company's own database.
						TEST_ENTERPRISE_OWNER_DATABASE_URL: enterprise.ownerUrl,
						TEST_ENTERPRISE_ADMIN_DATABASE_URL: enterprise.adminUrl,
					},
					// The HYPERDRIVE binding, pointed at the test database as stockroom_app, the same
					// least-privilege role the deployed Worker uses. Never your Neon branches.
					// HYPERDRIVE_ENTERPRISE_DEMO is the enterprise company's own database, also as stockroom_app.
					hyperdrives: { HYPERDRIVE: database.connectorUrl, HYPERDRIVE_ENTERPRISE_DEMO: enterprise.connectorUrl },
				},
			}),
		],
		test: {
			globalSetup: ["./test/global-setup.ts"],
			setupFiles: ["./test/setup.ts"],
			// The first request in each file loads the whole Worker, which now includes Better Auth,
			// and that cold start can take longer than Vitest's 5-second default on a slower laptop.
			testTimeout: 30_000,
		},
	};
});
