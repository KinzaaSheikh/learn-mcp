import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Each test file gets a fresh, empty copy of the AUTH_DB database. Create Better Auth's
// tables in it first, with the same migration files that cf d1 migrations apply uses.
// applyD1Migrations skips migrations that are already applied, so running it again is safe.
const testEnv = env as Env & { TEST_MIGRATIONS: D1Migration[] };
await applyD1Migrations(testEnv.AUTH_DB, testEnv.TEST_MIGRATIONS);
