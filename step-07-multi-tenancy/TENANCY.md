# Tenancy decision record: Stockroom sales server (step 07)

Status: **decided**, 2026-12-17. Built so far: the tenant context and helpers (prompt 3), the
tenants table and router (prompt 4), and the company tools (prompt 5); see "How it is built"
below, plus optional per-company SSO (prompt 6) and the cross-tenant suite (prompt 7), whose
results are under "Cross-tenant test results".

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

## How it is built (prompts 3 to 5)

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

- **Company settings** (`db/migrations/0011_company_settings.sql`, `src/company/settings.ts`):
  one row per company in Neon, under row-level security and through the router, so an
  enterprise company's settings live in its own database. No shared default: a company with no
  row is told so, and the first update must set all three. Cached in Workers KV under
  `tenantKey(ctx, "settings")` (`org:<orgId>:settings`), filled on read and deleted after each
  update commits. KV can be up to a minute stale in other locations after the delete.
- **Company tools** (`src/tools/company.ts`): `list_my_companies` (lists memberships and says to
  reconnect to work in another; nothing switches), `get_company_settings`, and the admin-only
  `update_company_settings`, `invite_member` and `remove_member`, which answer a member with a
  403-style error. Invite and remove write through Better Auth's database adapter, always for the
  company in the tenant context, and check the admin role themselves, because the organization
  plugin's endpoints need a browser session, not the connector's token. Members are named by
  email, never by user ID.
- **Removing a member** deletes the membership, cancels open invitations to that email, deletes
  the person's refresh tokens and remembered consents for this company, and clears it from their
  sessions. Their next call is refused, because membership is re-read on every request. An admin
  can't remove themselves, so a company always keeps at least one admin. "Not a member" reads
  the same whether the email has no account or belongs to another company.
- **Company picker** (`/select-company`): a user in several companies picks one between sign-in
  and consent; the token then speaks for that company for its whole life. Membership is checked
  when the pick is made (the plugin's set-active), again when the token's company is decided, and
  on every request. On returning from the picker the choice is final (`isContinuation`), so the
  page can't loop.

## Per-company single sign-on (prompt 6, optional)

**What it does.** Better Auth's SSO plugin (`@better-auth/sso`, in `src/auth/build-auth.ts`)
lets one company link its own OIDC identity provider (Okta, Microsoft Entra ID, Google
Workspace, Auth0...) or SAML provider to its organization. Staff then choose "sign in with your
company" on `/sign-in`, type their work email, sign in at their company's provider, and land in
that company with the **member** role.

**How a company links its provider.** A company admin, signed in to the server in a browser,
calls `POST /api/auth/sso/register` with their `organizationId`, a `providerId`, the provider's
`issuer`, the email `domain`, and `oidcConfig` (client ID and secret, issued by their IdP for the
redirect URI `<server>/api/auth/sso/callback/<providerId>`). The server refuses a registration
that names no company, and the plugin refuses anyone who isn't an admin of that company. The
domain must then be proven: `POST /api/auth/sso/request-domain-verification` gives a token for a
DNS TXT record at `_better-auth-token-<providerId>.<domain>`, and `POST /api/auth/sso/verify-domain`
checks it. Until then nobody can sign in through the provider, so one company can't claim
another's domain and catch its staff's sign-ins.

**What decides the company.** Only the provider the person actually signed in through, never
their email's domain. Someone who signs up with a password and an `@client.com` address gets
their own personal company, not the client's; a test proves it. Staff who arrive through SSO get
no personal company: the session hook sees the SSO callback and makes the linked company active.

**What decides the role.** This server, not the identity provider. Everyone provisioned through
SSO starts as a member, whatever groups the IdP sends; an admin promotes people here. Someone
already in the company keeps their role, and someone with an open invitation accepts it instead.
Removing someone in this server takes effect on their next call, even if their IdP account is
still active; disabling them in the IdP stops their next sign-in.

**How this differs from the step 4 SSO setup.** Step 4's optional SSO (which this fork didn't
build) answers only *who is this person?*: a provider not tied to any company, so a person who
signed in through it landed in their own personal company like any new user, and someone had to
add them to the right company by hand. Here the provider belongs to one company's organization:
registering it needs that company's admin, its domain must be verified, and signing in through it
puts the person straight into that company as a member. SSO still proves identity only; company
membership, role and every data check stay in this server, re-read on every request.

**When someone belongs to two companies.** For example, an accountant on Company A's staff (A's
SSO) who is also invited into Company B, or a consultant with a password account in two companies:
- They have **one account** (one email) with **two memberships**, and a role in each.
- Each provider provisions only into its own company: A's IdP can never add them to B.
- When they connect the server from Claude or ChatGPT, the **company picker** asks which company
  this connection is for. The token then speaks for that one company for its whole life, and every
  tool works only there. To work in the other company, they disconnect and reconnect and pick it
  (`list_my_companies` tells them so). Two connections, one per company, can exist side by side.
- Signing in through A's SSO proves who they are for both companies, but does not make A's
  company the only choice: membership, not the sign-in method, decides what they can pick.
- If B removes them, only B's access ends; A's connection keeps working.

**Limits.**
- The full OIDC round trip needs a real identity provider and isn't covered by the automated
  tests. They cover registration (company admin only, always linked to a company), the landing
  logic for an SSO callback, and that an email domain alone gives no access. Test the round trip
  by hand with a free developer tenant (for example Okta or Auth0) before relying on it.
- The plugin stores each provider's client secret in D1 as given, not encrypted, so D1 access must
  be treated as access to those secrets.
- An identity provider that sends `email_verified` marks the user's email verified, which is what
  lets SSO staff accept invitations without `npm run user:verify`.

## Cross-tenant test results

Run on 2026-12-18 with `npm test` in the Workers runtime against real Postgres (two test
databases, one shared and one dedicated). The suite is `test/tenancy/cross-tenant.test.ts`:
**26 of 26 attacks refused.** The whole run was 21 files and 287 tests, all passing.

**Set-up.** Company **A** is on the shared tier (the shared tables, `HYPERDRIVE`). Company **B** is on
the enterprise tier (its own database, `HYPERDRIVE_ENTERPRISE_DEMO`). Company **N** is a second
shared-tier company in the same tables as A, because a guessed ID only means something between
companies whose rows share a table. Each gets the demo data plus markers only it has: a renamed
customer, its own sales threshold, its admin's email, its company and user IDs. An attack fails
if any victim marker appears anywhere in a reply, or if anything of the victim's changes.

| Attack | Directions | Result |
| --- | --- | --- |
| Every read tool (who_am_i, list_company_members, list_my_companies, describe_schema, get_company_settings, list_orders, get_sales_summary three ways, all 10 answer_business_question questions, all 3 compare_designs questions) | A→B, B→A, A→N | Refused: no victim marker in any reply |
| The victim's company or user ID as an argument (`org_id`, `orgId`, `organizationId`, `user_id`, `tenant`) on every one of the 13 tools | A→B, B→A, A→N | Refused: strict input schemas reject the call |
| A guessed ID: create_order with the victim's real customer_id | A→B, B→A, A→N | Refused. In the same tables (A→N) it gets the same "not found" as a made-up ID; the victim's orders are unchanged in every direction |
| Settings: overwrite them, read them from Neon, read the victim's KV entry | A→B, B→A, A→N | Refused: only the attacker's own row and `org:<orgId>:settings` key change; the victim's KV entry and settings are untouched |
| People: remove the victim's admin by email, list the victim's members | A→B, B→A, A→N | Refused: "No member of your company…" (the same as for an unknown email); the victim's admin still works |
| Note and resource URIs: `resources/list`, and `resources/read` on note://, stockroom://, ui:// and kv:// URIs naming B | A→B | Refused: no resources are registered, every read is an error that reveals nothing |
| Prompts: `prompts/list`, and `prompts/get` with guessed names and B's ID | A→B | Refused: no prompts are registered |
| KV keys | A→B, B→A, A→N | Refused: no tool takes a key; every key is `tenantKey(ctx, …)`, and a hostile part can't leave the company's prefix (unit test) |
| A query with its WHERE clause removed, as stockroom_app, on all 13 company tables | A in shared, A in B's database, B in both, no company | Refused by row-level security alone: A sees only A, B sees only B, A sees nothing in B's database, and nothing at all is visible with no company set |
| Switching to a company the user isn't in: picking B on the company picker, and B written into A's session behind the server's back | A→B | Refused: set-active refuses, and the server re-checks membership before deciding the token's company, so it sends A back to the picker, where B isn't offered |
| A tool that switches company | A | None exists: list_my_companies only says to reconnect, and who_am_i still shows A |
| Access after removal: A's admin joins B, connects to B, and B removes them | A→B | Refused on the very next call with the same token ("no longer a member"); A's own connection still works, and connecting to B again fails |

**Does the suite catch a real leak?** I planted one bug: the settings cache key without the company
(`"settings"` instead of `tenantKey(ctx, "settings")`). The suite failed straight away, with
"get_company_settings leaked 111111.11" (company A's threshold, shown to another company). Then I
reverted the change. Every check above is meant to fail the same way if its boundary breaks.

**Not covered here.** The full SSO round trip with a real identity provider (see "Per-company
single sign-on"). Timing differences between companies, which are accepted at this size
(Decision). Background work (queues, Workflows, tasks and events), which arrives in steps 12 to 15
with the TenantEnvelope; this suite will grow with it.

## Limits written down

- **Invitations need a verified email.** The server sends no email, so nothing it does proves
  that a person owns the address they signed up with. An invitation is therefore accepted only on
  the server's signed-in page (`/accept-invitation`), only by a user whose email matches the
  invitation, and only if that email is verified (`requireEmailVerificationOnInvitation` in the
  organization plugin). Email-and-password sign-up never marks an email verified here, so until
  the server can send email (or a company signs in through its own identity provider, prompt 6),
  an operator must confirm the address with the person out of band and then run
  `npm run user:verify -- <email>`. The admin sends the accept link themselves; it is valid for
  7 days and works only for the invited address.
- A removed member's access ends on their next call, because membership is re-read on every
  request. Their token stays valid until it expires but is refused at `/mcp`.
