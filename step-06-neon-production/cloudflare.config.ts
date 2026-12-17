import { bindings, defineConfig } from "cf/config";

// Converted from wrangler.jsonc with `cf migrate`.
// Local secrets live in .dev.vars (see .dev.vars.example); cf migrate does not read or migrate that file.
// Deployed secrets are set with `cf workers secrets update <NAME>`.
// The config is a function of the mode: "development" for cf dev, "test" for the tests, and
// "production" when cf deploy builds. Only BETTER_AUTH_URL depends on it.
export default defineConfig(({ mode }) => ({
	worker: {
		// Each bootcamp step deploys as its own Worker, so earlier steps stay live while they are graded.
		name: "learn-mcp-step-06",
		// No nodejs_compat flag: Node.js compatibility is on by default for dates from 2026-08-04.
		compatibilityDate: "2026-12-14",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			// The business database: Neon Postgres, reached only through Hyperdrive, which keeps warm,
			// pooled connections near Neon so each request skips the slow TLS and login handshake.
			// Deployed, it is the Hyperdrive config learn-mcp-step-06-db: the step-06 branch (this
			// step's production branch), direct (not -pooler) host, as stockroom_app, the
			// least-privilege role from migration 0006. Query caching is OFF (cf hyperdrive edit
			// <id> --caching-disabled): the cache keys on the SQL text and parameters, not on the
			// company a transaction sets, so it could hand one company another's rows (lesson 19.9).
			// The Worker holds no connection string or password: Hyperdrive stores them.
			// Locally, cf dev reads CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE from .env
			// (git-ignored; npm run db:connector -- .env writes it), the step-06-dev branch as
			// stockroom_app. The tests bind their own database in vitest.config.ts.
			HYPERDRIVE: bindings.hyperdrive({
				id: "08ff7948c66e44428ff6c6042bb48126",
			}),
			// Better Auth's database: users, sessions, companies, members and OAuth clients. Auth data only;
			// business data goes to Neon from step 5. This step's own database, never another step's.
			// Created with: cf d1 create --name learn-mcp-step-06-auth. Local dev and tests use a local copy.
			AUTH_DB: bindings.d1({
				id: "eaf6b55d-cc1f-4827-9bde-af1e953733bc",
			}),
			// The public base URL of this Worker. Better Auth uses it as the OAuth issuer, and <url>/mcp is the
			// resource every token is bound to. Locally (cf dev and the tests) it is the dev server's address,
			// whose port vite.config.ts pins to 8787.
			BETTER_AUTH_URL: bindings.text(
				mode === "development" || mode === "test"
					? "http://localhost:8787"
					: "https://learn-mcp-step-06.bad-mcp.workers.dev",
			),
			// Signs Better Auth's session cookies and encrypts its secrets at rest. Never in this file:
			// locally it comes from .dev.vars, and when deployed from a Worker secret
			// (cf workers secrets update BETTER_AUTH_SECRET, run by you in your own terminal).
			BETTER_AUTH_SECRET: bindings.secret(),
		},
	},
}));
