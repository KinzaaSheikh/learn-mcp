import { bindings, defineConfig } from "cf/config";

// Converted from wrangler.jsonc with `cf migrate`.
// Local secrets live in .dev.vars (see .dev.vars.example); cf migrate does not read or migrate that file.
// Deployed secrets are set with `cf workers secrets update <NAME>`.
// The config is a function of the mode: "development" for cf dev, "test" for the tests, and
// "production" when cf deploy builds. Only BETTER_AUTH_URL depends on it.
export default defineConfig(({ mode }) => ({
	worker: {
		// Each bootcamp step deploys as its own Worker, so earlier steps stay live while they are graded.
		name: "learn-mcp-step-05",
		// No nodejs_compat flag: Node.js compatibility is on by default for dates from 2026-08-04.
		compatibilityDate: "2026-12-13",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			// The business database: Neon Postgres, the step-05 branch when deployed. A secret, because
			// the connection string holds the database password: locally it comes from .dev.vars (your
			// dev branch), and when deployed from a Worker secret (cf workers secrets update DATABASE_URL,
			// run by you in your own terminal). Step 6 replaces it with Hyperdrive.
			DATABASE_URL: bindings.secret(),
			// Better Auth's database: users, sessions, companies, members and OAuth clients. Auth data only;
			// business data goes to Neon from step 5. This step's own database, never another step's.
			// Created with: cf d1 create --name learn-mcp-step-05-auth. Local dev and tests use a local copy.
			AUTH_DB: bindings.d1({
				id: "da314a0f-01d3-46dc-8d75-e6eb9f6aaa53",
			}),
			// The public base URL of this Worker. Better Auth uses it as the OAuth issuer, and <url>/mcp is the
			// resource every token is bound to. Locally (cf dev and the tests) it is the dev server's address,
			// whose port vite.config.ts pins to 8787.
			BETTER_AUTH_URL: bindings.text(
				mode === "development" || mode === "test"
					? "http://localhost:8787"
					: "https://learn-mcp-step-05.bad-mcp.workers.dev",
			),
			// Signs Better Auth's session cookies and encrypts its secrets at rest. Never in this file:
			// locally it comes from .dev.vars, and when deployed from a Worker secret
			// (cf workers secrets update BETTER_AUTH_SECRET, run by you in your own terminal).
			BETTER_AUTH_SECRET: bindings.secret(),
		},
	},
}));
