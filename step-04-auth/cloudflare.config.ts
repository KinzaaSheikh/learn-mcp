import { bindings, defineConfig } from "cf/config";

// Converted from wrangler.jsonc with `cf migrate`.
// Local secrets live in .dev.vars (see .dev.vars.example); cf migrate does not read or migrate that file.
// Deployed secrets are set with `cf workers secrets update <NAME>`.
// The config is a function of the mode: "development" for cf dev, "test" for the tests, and
// "production" when cf deploy builds. Only BETTER_AUTH_URL depends on it.
export default defineConfig(({ mode }) => ({
	worker: {
		// Each bootcamp step deploys as its own Worker, so earlier steps stay live while they are graded.
		name: "learn-mcp-step-04",
		// No nodejs_compat flag: Node.js compatibility is on by default for dates from 2026-08-04.
		compatibilityDate: "2026-12-12",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			// The notes, shared by every copy of the Worker. This step's own namespace, never step 03's or step 05's.
			// Created with: cf kv namespaces create --title learn-mcp-step-04-notes. Local dev and tests use a local copy, not this one.
			NOTES: bindings.kv({
				id: "cfc24d4d2db7448e92b9f049659f52f8",
			}),
			// Better Auth's database: users, sessions, companies, members and OAuth clients. Auth data only;
			// business data goes to Neon from step 5. This step's own database, never another step's.
			// Created with: cf d1 create --name learn-mcp-step-04-auth. Local dev and tests use a local copy.
			AUTH_DB: bindings.d1({
				id: "cebd453b-a526-4217-877f-8f12a9a94196",
			}),
			// The public base URL of this Worker. Better Auth uses it as the OAuth issuer, and <url>/mcp is the
			// resource every token is bound to. Locally (cf dev and the tests) it is the dev server's address,
			// whose port vite.config.ts pins to 8787.
			BETTER_AUTH_URL: bindings.text(
				mode === "development" || mode === "test"
					? "http://localhost:8787"
					: "https://learn-mcp-step-04.bad-mcp.workers.dev",
			),
			// Signs Better Auth's session cookies and encrypts its secrets at rest. Never in this file:
			// locally it comes from .dev.vars, and when deployed from a Worker secret
			// (cf workers secrets update BETTER_AUTH_SECRET, run by you in your own terminal).
			BETTER_AUTH_SECRET: bindings.secret(),
		},
	},
}));
