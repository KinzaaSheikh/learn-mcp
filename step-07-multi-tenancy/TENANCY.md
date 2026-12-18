# Tenancy decision record: Stockroom sales server (step 07)

Status: **decided**, 2026-12-17. Built so far: the tenant context and helpers (prompt 3) and the
tenants table and router (prompt 4); see "How it is built" below. Prompts 5 to 7 still to come.

## Context

Stockroom sells to many small distributors and retailers. Each one is a **tenant** (a company, an
`organization` in Better Auth). Most are small. A few larger customers will ask for their data to
be kept apart, for a contract, a country's rules or their own backup schedule. Step 06 already
keeps every business row in shared tables, with `org_id` and row-level security (RLS) forced on.
The company is set for one transaction at a time by `forTenant()` in `src/db/tenant.ts`.

Sources: [Neon: multitenancy](https://neon.com/docs/guides/multitenancy); book lessons 18.9,
18.10, 18.12, 18.14, 19.7, 19.9, 19.10, 19.11; field guide checklists F7 and F9.

## The three models compared

| | **Shared schema + RLS** (pool) | **Schema per tenant** (bridge) | **Database / Neon project per tenant** (silo) |
| --- | --- | --- | --- |
| **Isolation** | Postgres refuses other companies' rows by itself. A query that forgets its `WHERE org_id` still sees only the company set for the transaction. Unset, it sees nothing, so it fails closed. Still needs rules for what RLS doesn't cover: keys, errors, counts, roles that bypass RLS, views, `TRUNCATE` and logs (19.10). | The connection's `search_path` is the only guard. Forget to set it, or leave it set on a pooled connection, and the query reads whichever schema is current. That fails open. | Separate database or project. A mistake has to pick the wrong connection to leak. The connection choice is the only guard, so it must be made in one place. Neon calls a project per tenant "complete isolation", with its own compute. |
| **Cost** | A few rows per company. One compute and one Hyperdrive config for everyone. | A set of tables per company, on the same compute. | A database, or a whole Neon project with its own compute, per company. Neon scales idle projects to zero, so inactive ones cost almost nothing. Each still needs its own Hyperdrive config: 10 per account on the free plan. |
| **Migrations** | One migration, run once. | The same migration run once per schema. Thousands of schemas strain the system catalog and make a failed rollout hard to finish. | The same migration run once per database. Needs a runner that loops over every tenant and records each one's version (Neon suggests a catalog database). |
| **Noisy neighbours** | One heavy company can slow the rest, because everyone shares the compute and connections. Mitigate with per-company rate limits, pagination and indexes that start with `org_id`. | Same as shared: one compute. | Solved when each tenant has its own Neon project: its compute scales on its own. Many databases in one project still share that project's compute. |
| **Backups and restore** | Point-in-time restore covers everyone together. Restoring one company means exporting its rows through RLS, not rolling the database back. | Same as shared: Neon notes that a schema per tenant prevents an instant per-customer restore. | Per-customer point-in-time restore and branching, without touching other tenants. Each tenant can have its own backup schedule. |
| **Compliance** | Data for every company sits in one region and one database. Export and deletion must go through the policies (export as the reader role with the company set, delete by `org_id`, then verify zero rows). Hard to promise a customer "your data is never stored with anyone else's". | Slightly better story than shared, but the same database, region and superuser. | Strongest: a project can live in the region a contract requires, with its own keys, credentials and retention. Deleting a tenant can mean deleting its project. |
| **Best for** | Many small companies. | Rarely. Neon calls it "generally not recommended" for SaaS. It has silo's migration cost without silo's isolation. | A few large or regulated companies, sold as a higher tier. |

Where the sources agree and differ: Neon's guide leans towards a project per tenant wherever
possible. The book (19.7) starts every company in shared tables and moves a company out only for
a reason you can write down. Both agree on shared tables for the many small ones and a dedicated
database for regional or contractual needs. Neither recommends a schema per tenant, or a Neon
*branch* per tenant.

## Decision

1. **Shared schema with RLS is the default (the "shared" tier).** Every new company starts here:
   shared tables, `org_id` in every key, RLS forced on, `stockroom_app` (no `BYPASSRLS`) reached
   only through the shared Hyperdrive config with caching off, and the company set per transaction
   with `set_config('app.tenant_id', $1, true)`.
2. **A dedicated Neon database for an "enterprise" tier.** A company moves only for a written
   reason: a contract, data residency, a size that would slow others, or its own backup schedule.
   It gets its own Neon project, placed in the region it needs. The bootcamp uses one, so a
   second database in the same project is an acceptable stand-in that doesn't solve noisy
   neighbours or residency. It also gets its own `stockroom_app` role and its own Hyperdrive config
   with caching off. **RLS stays on there too**, so a routing bug still can't read across companies.
3. **No schema per tenant.** It costs as much to migrate as silo and isolates no better than the
   pool, with a guard that fails open.
4. **Same code, same migrations for both tiers.** A `tenants` table (`org_id`, `tier`,
   `database binding`) feeds one tenant router. Tools never know which tier they run on. One
   `npm run migrate` applies `db/migrations/` to every tenant database and stops on the first
   failure.
5. **The company comes only from the verified token** (`org_id` claim, chosen on the consent
   screen). It never comes from a tool argument, a header, the URL or anything the model writes.
   Membership and role are re-read from the auth database on every request. Switching companies
   means reconnecting.

Known costs we accept: the shared tier has no per-company point-in-time restore and shares compute.
Timing side channels between companies on shared tables are accepted at this size (19.10, gap 7).

## Every place the server touches company data, and how each gets the tenant context

The plan: prompt 3 adds a `tenant` module. It resolves `TenantContext = { orgId, userId, role,
tier, requestId }` **once per request** in `src/index.ts`, after `requireMcpAuth` checks the token.
It replaces today's `Identity` plus `getIdentity()`. Handlers read it with `getTenant()`. No
module-level variable ever holds it. Only the tenant router opens a business-database transaction.

### Request entry and auth

| Where | Today | Plan |
| --- | --- | --- |
| `src/index.ts` `protectedMcp` | `resolveIdentity()` reads `sub` and `org_id` from the verified token and re-checks membership and role in D1 on every request. It returns 403 if the user is no longer a member. | Becomes `resolveTenant()`, which also reads `tier` (from the `tenants` table, cached in KV under `org:<orgId>:tier`) and makes a `requestId`. It is still the only place a company is read. |
| `src/auth/build-auth.ts` (`customAccessTokenClaims`, consent and active company) | Puts `org_id` in the token from the consent's `referenceId` (the active company). The personal company is created on first sign-in. | Unchanged as the source. Add a re-check of membership at refresh (F9, Better Auth doesn't do it by itself). Removing a member also deletes their refresh tokens and consents. |
| `src/auth/pages.ts` (company picker) | Lists the signed-in user's companies. | Lists only the user's memberships. A hand-crafted pick without membership is refused when the token is minted. |

### Tools (all get the company from `getTenant()`, none takes `org_id` or `user_id` as input)

| Tool | Data | Plan |
| --- | --- | --- |
| `who_am_i` | Context only | Returns `orgId`, `role` and `tier` from the context. |
| `list_company_members` (admin) | D1 `member` and `user`, `where organizationId = ?` | Role check from the context. The D1 query keeps binding `orgId` from the context. |
| `describe_schema` | `information_schema` (shared metadata) plus per-table row counts | Counts run through the router (they must be counted inside the company's transaction, 19.10). The column list is the same for every tenant. |
| `answer_business_question` | Neon sales tables | `forTenant()` becomes `router.forTenant(ctx, …)`. It keeps `org_id = $1` as a second guard. |
| `compare_designs` | `staging.flat_sales` plus normalized tables | Same as above. RLS already covers the staging tables. |
| `list_orders` | Neon orders and its **cursor** | Through the router. The cursor is plain base64 today and holds no company. Plan: seal it (HMAC) with `orgId` and `userId` and refuse a cursor from another company or person (18.12, rule 4). |
| `get_sales_summary` | Neon aggregates | Through the router. Counts and totals are computed inside the company's transaction. |
| `create_order` (write) | Neon `orders`, `order_items`, `order_counters`; `created_by = userId` | Through the router. The membership and role re-check happens just before the write. "Customer not found" reads the same whether the ID exists in another company or not at all. |
| *New:* `list_my_companies` | D1 memberships for `userId` | Lists the caller's own companies. It never switches: it says to reconnect. |
| *New:* `get_company_settings` / `update_company_settings` (admin) | Neon `company_settings` (RLS) plus KV cache | Read through the router. Cached in KV under `tenantKey(ctx, "settings")`, cache cleared on update. The role check comes from the context. |
| *New:* `invite_member` / `remove_member` (admin) | D1 through Better Auth's adapter | The organisation ID always comes from the context. Removal deletes refresh tokens and consents, and the member loses access on the next call. Invitations are accepted only by a signed-in user whose verified email matches. |

### Resources and prompts

None are registered today (the step 3 notes resources and prompts went away with the notes in step
5). Rule for any we add: the URI never carries a company that's trusted. The handler resolves the
company from `getTenant()`, and a URI naming another company's object gets the same "not found" as
a missing one. Resource lists and reads that depend on the caller return `cacheScope: "private"`.

### KV, Durable Objects, background work

| Where | Plan |
| --- | --- |
| Workers KV (new in this step: settings and tier cache) | Every key built with `tenantKey(ctx, ...parts)`, which gives `org:<orgId>:...`. No raw string keys. A test checks that company A can't read B's key. |
| Durable Objects (step 11) | Named with `tenantObjectName(ctx)`, which gives `org:<orgId>:user:<userId>`, never from tool input. |
| Queues, Workflows, tasks, events (steps 12 to 15) | Carry a `TenantEnvelope { orgId, userId, requestId }`. Handlers re-check membership and role before each write. |

### Logs, errors, rate limits

| Where | Today | Plan |
| --- | --- | --- |
| `console.error` in `src/db/client.ts` and `storeError()` | Error shape only (`safeError`), no values. | Keep it. Add one structured line per tool call: `orgId`, `userId`, `requestId`, tool, outcome and duration. Never the token, arguments, rows, SQL or connection string. Calls refused before the token check log no company. |
| Error messages to the model | Plain, with no database detail. | Keep "not found" identical across companies (19.10, gap 2). |
| Rate limits | Better Auth's, per IP address, on the sign-in endpoints only. | Add a per-company limit with a smaller per-person limit inside it, keyed by `tenantKey`. Durable Objects arrive in step 11, so for now this is a noted gap against noisy neighbours. |

### Scripts (run by you as the owner, never by the Worker)

| Script | Plan |
| --- | --- |
| `scripts/migrate.ts` | Loops over the shared database plus every dedicated tenant database and records each one's version. |
| `scripts/seed-my-company.ts`, `scripts/sql.ts` | Take the company as an explicit argument (operator tools). They set it per transaction or per private session, and never run in the Worker. |
| `scripts/connector-login.ts` | Run once per database, so each dedicated database gets its own `stockroom_app` password. |

## How it is built (prompts 3 and 4)

- **Tenant context** (`src/tenant/context.ts`): `{ orgId, userId, role, tier, databaseBinding,
  requestId }`, resolved once per request in `src/index.ts`. Membership and role are re-read
  from D1 every time; the tier comes from the router. Handlers read it with `getTenant()`.
- **Tenants table** (`db/migrations/0010_tenants.sql`), in the shared database: one row per
  company that isn't on the default shared tier, with the Hyperdrive binding of its own
  database. Row-level security is forced on it; the connector can only read its own row.
  Companies are moved by an operator with `npm run tenant:tier`, never by a tool.
- **Tenant router** (`src/tenant/router.ts`): looks up the company's placement once per request
  and opens the transaction on the right Hyperdrive binding, with the company set for that
  transaction on both tiers. A binding the Worker doesn't have is an error, never a fallback to
  the shared database. Tools call `forTenant(getTenant(), ...)` and never see the tier or binding;
  a test fails if any tool file mentions them.
- **Dedicated database**: Neon project `learn-mcp-enterprise-demo`, with branches `step-07`
  (production) and `step-07-dev`, behind the binding `HYPERDRIVE_ENTERPRISE_DEMO`, as its own
  `stockroom_app` role, caching off.
- **Migrations**: `npm run migrate:all` applies `db/migrations/` to the shared database and then
  every `DATABASE_URL_HYPERDRIVE_*` database, stopping at the first failure; a test checks the
  shared and dedicated test databases have the same migrations and checksums.
- **Cost of this design**: one extra query per request (the tenants lookup on the shared
  database). To cache it later in KV under `tenantKey(ctx, "placement")`, the cache must be
  cleared when `npm run tenant:tier` runs.

## Cross-tenant test results

To be filled in by prompt 7 (`test/tenancy/`).

## Limits written down

- Invitations: the server sends no email, so an invitation is accepted only by a signed-in user
  whose verified email matches it (prompt 5).
- A removed member's access ends on their next call, because membership is re-read on every
  request. Their token stays valid until it expires but is refused at `/mcp`.
