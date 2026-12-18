import { bindings, defineConfig } from "cf/config";

// Converted from wrangler.jsonc with `cf migrate`.
// Local secrets live in .dev.vars (see .dev.vars.example); cf migrate does not read or migrate that file.
// Deployed secrets are set with `cf workers secrets update <NAME>`.
// The config is a function of the mode: "development" for cf dev, "test" for the tests, and
// "production" when cf deploy builds. Only BETTER_AUTH_URL depends on it.
export default defineConfig(({ mode }) => ({
	worker: {
		// Each bootcamp step deploys as its own Worker, so earlier steps stay live while they are graded.
		name: "learn-mcp-step-07",
		// No nodejs_compat flag: Node.js compatibility is on by default for dates from 2026-08-04.
		// 2026-12-15, not the step's creation day (2026-12-17): the pinned workerd supports dates up to 2026-12-15.
		compatibilityDate: "2026-12-15",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			// The business database: Neon Postgres, reached only through Hyperdrive, which keeps warm,
			// pooled connections near Neon so each request skips the slow TLS and login handshake.
			// Deployed, it is the Hyperdrive config learn-mcp-step-07-db: the step-07 branch (this
			// step's production branch), direct (not -pooler) host, as stockroom_app, the
			// least-privilege role from migration 0006. Query caching is OFF (cf hyperdrive edit
			// <id> --caching-disabled): the cache keys on the SQL text and parameters, not on the
			// company a transaction sets, so it could hand one company another's rows (lesson 19.9).
			// The Worker holds no connection string or password: Hyperdrive stores them.
			// Locally, cf dev reads CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE from .env
			// (git-ignored; npm run db:connector -- .env writes it), the step-07-dev branch as
			// stockroom_app. The tests bind their own database in vitest.config.ts.
			HYPERDRIVE: bindings.hyperdrive({
				id: "5238340b68614b2f9cecf45a3b14a7b2",
			}),
			// The enterprise demo company's OWN database (TENANCY.md): the Neon project
			// learn-mcp-enterprise-demo, branch step-07, direct host, as that project's own
			// stockroom_app, caching off. Created with npm run hyperdrive:create from
			// hyperdrive.enterprise-demo.json. The tenant router uses it for any company whose row in
			// public.tenants names HYPERDRIVE_ENTERPRISE_DEMO; no tool refers to it. Locally, cf dev
			// reads CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE_DEMO from .env
			// (npm run db:connector -- .env HYPERDRIVE_ENTERPRISE_DEMO), the step-07-dev branch.
			// Add one binding like this for each enterprise company.
			HYPERDRIVE_ENTERPRISE_DEMO: bindings.hyperdrive({
				id: "c62871dff83347bfb033398218d6bf3c",
			}),
			// A read-through cache of per-company settings (Neon stays the source of truth). Every key
			// is built with tenantKey(ctx, ...), so it starts with org:<orgId>: and two companies can
			// never share an entry. KV can be up to a minute stale in other locations after a write or
			// delete, which is fine for settings. Created with:
			// cf kv namespaces create --title learn-mcp-step-07-cache. Local dev and tests use a local copy.
			CACHE: bindings.kv({
				id: "77b7ee0484c74018bd14e4bf6192b9a3",
			}),
			// Better Auth's database: users, sessions, companies, members and OAuth clients. Auth data only;
			// business data goes to Neon from step 5. This step's own database, never another step's.
			// Created with: cf d1 create --name learn-mcp-step-07-auth. Local dev and tests use a local copy.
			AUTH_DB: bindings.d1({
				id: "ff49b2fb-3337-431c-8825-b31d72de5ee5",
			}),
			// The public base URL of this Worker. Better Auth uses it as the OAuth issuer, and <url>/mcp is the
			// resource every token is bound to. Locally (cf dev and the tests) it is the dev server's address,
			// whose port vite.config.ts pins to 8787.
			BETTER_AUTH_URL: bindings.text(
				mode === "development" || mode === "test"
					? "http://localhost:8787"
					: "https://learn-mcp-step-07.bad-mcp.workers.dev",
			),
			// Signs Better Auth's session cookies and encrypts its secrets at rest. Never in this file:
			// locally it comes from .dev.vars, and when deployed from a Worker secret
			// (cf workers secrets update BETTER_AUTH_SECRET, run by you in your own terminal).
			BETTER_AUTH_SECRET: bindings.secret(),
		},
	},
}));
