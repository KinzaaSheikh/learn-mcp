import { env } from "cloudflare:workers";

// Two ways into the test database, mirroring production:
// - the Worker's own way, env.HYPERDRIVE.connectionString, as stockroom_app (least privilege);
// - the owner's, the way the scripts in scripts/ use it (copy_demo_company). Since migration
//   0008 it sees only the company set for its transaction, like everyone else.
export const connectorUrl = (): string => env.HYPERDRIVE.connectionString;
export const ownerUrl = (): string => (env as Env & { TEST_OWNER_DATABASE_URL: string }).TEST_OWNER_DATABASE_URL;
// - the superuser, which skips row-level security: for setting up and inspecting several
//   companies' rows at once, and for test/query-scope.test.ts.
export const adminUrl = (): string => (env as Env & { TEST_ADMIN_DATABASE_URL: string }).TEST_ADMIN_DATABASE_URL;
// - the enterprise test company's own database, as its owner and as the superuser.
export const enterpriseOwnerUrl = (): string => (env as Env & { TEST_ENTERPRISE_OWNER_DATABASE_URL: string }).TEST_ENTERPRISE_OWNER_DATABASE_URL;
export const enterpriseAdminUrl = (): string => (env as Env & { TEST_ENTERPRISE_ADMIN_DATABASE_URL: string }).TEST_ENTERPRISE_ADMIN_DATABASE_URL;
