// Used only by Better Auth's CLI to generate the D1 schema:
//   npx auth generate --config auth.config.ts --output <a scratch file>
// It prints the whole schema; copy only the tables that are new into the next numbered migration
// (0001 is the first schema, 0002 adds the rate-limit table, 0003 the SSO providers).
// The CLI runs in Node, where there is no D1 binding, so it gets the same plugins with an empty
// in-memory SQLite database (same SQL dialect as D1). The Worker never imports this file.
import { DatabaseSync } from "node:sqlite";
import { buildAuth } from "./src/auth/build-auth";

export const auth = buildAuth({
	database: new DatabaseSync(":memory:"),
	baseURL: "http://localhost:8787",
	secret: "schema-generation-only-not-a-real-secret",
});
