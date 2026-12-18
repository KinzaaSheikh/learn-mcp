# Step 06 notes: Production data tools on Neon

Live MCP endpoint: https://learn-mcp-step-06.bad-mcp.workers.dev/mcp (deployed 2026-12-14, redeployed 2026-12-17 with the list_orders text fix)

## Resources

| What | Name | ID |
| --- | --- | --- |
| D1 (sign-in data only) | `learn-mcp-step-06-auth` | `eaf6b55d-cc1f-4827-9bde-af1e953733bc` |
| Neon production branch | `step-06` (from `step-05`) | `br-holy-mode-bi61n505` |
| Neon dev branch | `step-06-dev` (from `step-06`) | `br-cold-glade-bit29yn0` |
| Hyperdrive (caching off) | `learn-mcp-step-06-db` → `step-06`, as `stockroom_app` | `08ff7948c66e44428ff6c6042bb48126` |

## Two roles

- **Owner** (`neondb_owner`): runs `npm run migrate` and `npm run seed`, from `DATABASE_URL` in `.dev.vars`. Only scripts on my machine use it.
- **Connector** (`stockroom_app`): the only role the Worker uses, through Hyperdrive. Made in SQL by migration `0006_connector_role.sql`, not in the Neon console, because console and API roles join `neon_superuser` and get `BYPASSRLS`. It can `SELECT`, `INSERT` and `UPDATE` the five business tables and read the step-5 practice tables, and nothing else: no DDL, no `DELETE`, no `TRUNCATE`, no `schema_migrations`, no `copy_demo_company`. `test/connector-role.test.ts` checks all of this, including `rolbypassrls = false`.
- `npm run db:connector -- <.env file>` gives the connector a new random password on one branch and writes its connection string to a git-ignored file, without printing it. `.env` (dev branch) feeds `cf dev`; `.env.production-connector` (step-06 branch) was used once to create the Hyperdrive config and can be deleted, or rerun to rotate the password (then update Hyperdrive with `cf hyperdrive edit`).

## What pooling changes

Without Hyperdrive, every tool call opened a fresh TLS connection to Neon and logged in, which costs several round trips before the first query. With Hyperdrive, the Worker's `new Client(env.HYPERDRIVE.connectionString)` only reaches Hyperdrive in the same Cloudflare location, and Hyperdrive runs the query on one of a few warm connections it keeps open to Neon, so many short requests share a handful of real connections instead of each making one. Hyperdrive gets Neon's **direct** host, not the `-pooler` one, because it is the pooler.

The price: a real connection is shared between requests, so nothing may be set per session (`SET ...`), or the next company's request would inherit it. The company will be set per transaction with `set_config('app.tenant_id', $1, true)` (prompt 6, lesson 19.9).

## Why query caching is off

Hyperdrive can cache read results keyed on the SQL text and its parameters. Once row-level security decides the rows from `app.tenant_id`, two companies send the same SQL with the same parameters and get different rows, and a cache that doesn't see the company setting could hand company B what it stored for company A. Writes also don't clear the cache, so an order just created could look missing. So caching is disabled (`cf hyperdrive edit <id> --caching-disabled`).

## Row-level security (prompt 6)

Migration `0008_row_level_security.sql` turns on **and forces** row-level security on all 11 tables that hold company rows (the six business tables and the five step-5 practice tables in `staging`), with one policy each, for all roles:

```sql
using      (org_id = current_setting('app.tenant_id', true))
with check (org_id = current_setting('app.tenant_id', true))
```

With no company set, `current_setting(..., true)` is null, so every query sees nothing and can write nothing: it fails closed.

- **One door:** `forTenant(ctx, fn)` in `src/db/tenant.ts` opens a transaction, runs `set_config('app.tenant_id', $1, true)` with the company from the verified token (a bound parameter, never pasted into SQL), runs the tool's queries and commits, or rolls back on any error. Every tool uses it, and no tool imports the connection helper any more. The `true` makes the setting last for the transaction only, because Hyperdrive shares its connections between requests.
- **Owner scripts set the company too.** `copy_demo_company` (used by `npm run seed`) reads as the demo company into temporary tables, then writes as yours. `npm run sql` sets the demo company (or the one you pass). The tests run the owner as `learn_mcp_owner`, a non-superuser without BYPASSRLS, so FORCE really binds it there, and the seed still works.
- **Found on Neon:** `neondb_owner` has **BYPASSRLS** (it comes with Neon's owner role and can't be removed without a superuser), so on Neon, FORCE does **not** bind the owner: the scripts see every company. That's one more reason the Worker never connects as the owner, and why the scripts set the company anyway (correct if the owner ever loses BYPASSRLS, and in the tests).

### The gaps from lesson 19.10

| Gap | How it's closed | Checked by |
| --- | --- | --- |
| "Not found" tells you a row exists elsewhere | `create_order` gives one message for a missing or another company's customer, and suggests products only from your own company | `data-matrix` and `create-order` tests |
| `TRUNCATE` ignores row-level security | Revoked from the owner and `public`; the connector never had it | `data-matrix`: "gives neither the owner nor the connector TRUNCATE" |
| `SECURITY DEFINER` functions run as their owner | None exist; new functions are no longer executable by everyone by default; `copy_demo_company` isn't executable by the connector | `data-matrix` catalog test, `connector-role` test |
| Views and materialized views skip the caller's policies | None the connector can read (a view would need `security_invoker`) | `data-matrix` catalog test |
| Rows in logs and errors | `safeError()` logs only an error's code, table, constraint and routine, never its message or detail (a unique violation's detail holds the row's values); the model only ever gets our own messages | `safe-error` test |
| Query caching across companies | Hyperdrive caching is off (prompt 3) | `cloudflare.config.ts` comment |
| A role that skips the policies | The Worker's role has no BYPASSRLS and owns no table | `connector-role` test |

### Which check catches which bug

I planted each bug, ran the checks, saw the result below, and removed it.

| Planted bug | Data matrix (`test/data-matrix.test.ts`) | Query check (`test/query-scope.test.ts`) |
| --- | --- | --- |
| 1. A policy with `WITH CHECK (true)` (on `customers`) | **Caught:** "public.customers: company B can't insert a row for company A" failed, because the insert succeeded | Passes, because the queries themselves are fine |
| 2. A query outside `forTenant` (`list_orders` called the connection helper directly) | **Caught:** "sees its own 245 orders through every data tool" failed with 0: with no company set, row-level security shows nothing | Passes, because the SQL is fine; it's the call that's wrong |
| 3. A tool query with no `org_id` in its WHERE (`monthly_revenue` used `where $1::text is not null`) | **Misses it:** all 67 tests pass, because row-level security still hides the other companies' rows, so the answer is right | **Caught:** "answer_business_question monthly_revenue" failed, because without policies it added up three companies' revenue |

Why each one works:

- **The matrix** acts as one company against every table (reads, inserts, updates, with and without a company set) and every tool, and also checks that the right company *does* see its rows. So it catches what the **database** gets wrong (bug 1) and a tool that **doesn't set the company** (bug 2, which shows up as missing data, not leaked data). It can't see a missing `WHERE`, because the policy covers for it.
- **The query check** runs every query the tools run twice for one company: as a superuser that skips row-level security with no company set, and as the Worker would (connector role, company set). The answers must match. A query that forgets its company filter picks up the other companies' rows in the first run, so the answers differ (bug 3). It is the guard for the day the policy is wrong, or the query runs as a role that skips it, like `neondb_owner` on Neon.
- Bug 1 on `UPDATE`: moving your own row to another company was still refused with `WITH CHECK (true)`, because an `UPDATE` with a `WHERE` must also pass the policy's `USING` for the new row. Only the `INSERT` leaked, which is why the matrix tries both.

So the two checks together cover the policy, the door (`forTenant`) and each query, and neither is enough alone.

### Known limit: the Neon owner has BYPASSRLS

- **It can't be removed on Neon.** `neondb_owner` comes with `BYPASSRLS`, and only a Postgres superuser can take that attribute away. Neon gives no one superuser, so `ALTER ROLE neondb_owner NOBYPASSRLS` is refused. On Neon, `FORCE ROW LEVEL SECURITY` therefore doesn't bind the owner's scripts: they see every company.
- **It's a master key either way.** Even without `BYPASSRLS`, any table's owner can turn its policies off (`ALTER TABLE ... NO FORCE` or `DISABLE ROW LEVEL SECURITY`). So the owner credential has to be guarded like an admin password, whatever its attributes.
- **The four rules this step already follows:**
  1. The Worker connects only as `stockroom_app` (no `BYPASSRLS`, owns no table) through Hyperdrive, and `test/connector-role.test.ts` fails if that changes.
  2. The owner's connection string lives only in git-ignored files on my machine (`.dev.vars`), used by the scripts (`migrate`, `seed`, `sql`), never in a Worker secret, a log or a chat.
  3. Every tool query keeps its own `org_id = $1` filter, and `test/query-scope.test.ts` proves each query returns one company's rows even with row-level security skipped.
  4. The scripts set the company anyway (`copy_demo_company`, `npm run sql`), so they stay correct if the owner ever loses `BYPASSRLS`, as it already has in the tests.
- **Planned fix, step 16 (security hardening):** a `stockroom_migrator` role, created in SQL without `BYPASSRLS`, that owns the tables and runs migrations and seeding, so FORCE really binds them on Neon; `neondb_owner` then becomes an emergency key only.
  Outline of that plan:
  1. Migration `0009_migrator_role.sql`, run once as `neondb_owner`: create `stockroom_migrator` in SQL (no `BYPASSRLS`, superuser, `CREATEROLE` or `CREATEDB`; `NOLOGIN` at first), `GRANT stockroom_migrator TO neondb_owner` so ownership can be handed over, then move to it every table in `public` and `staging` (with `schema_migrations` and their sequences), `copy_demo_company` and the `staging` schema; grant `CREATE` on `public`, and set its default privileges so new functions aren't executable by everyone. Existing grants (`stockroom_app`'s rights, the removed `TRUNCATE`) carry over.
  2. A login kept off the chat: generalize `npm run db:connector` to `npm run db:login -- <role> <file>`. `.dev.vars` then points the scripts at the migrator, the `neondb_owner` string moves to a git-ignored `.env.admin` for emergencies, and production gets `.env.production-migrator`.
  3. Proof on Neon: an `npm run db:check-roles` that fails unless no business table's owner has `BYPASSRLS` and FORCE is on everywhere, plus a data-matrix catalog check for the same. Then, as the migrator on the dev branch, no company set sees 0 orders, the demo company sees 245, and the seed still works.
  4. Safest order: full tests, then the dev branch, then the production branch.
  5. Trade-offs: migrations that create roles (like 0006) still need the admin key; undo is `ALTER ... OWNER TO neondb_owner`; the Neon console's SQL editor still runs as `neondb_owner`.

### A real bug the tests found: the seed copied without a company filter

While deploying (prompt 7), a test failed once in three runs: `copy_demo_company` from migration 0008 read the demo company's rows with no `where org_id = demo`, relying on row-level security alone. That is planted bug 3 in our own seed function. On Neon it would have been a real leak, because `neondb_owner` has BYPASSRLS: run there, the seed would have copied every company's rows into mine. The test superuser also skips row-level security, so the test saw extra rows whenever another test file had just added a company. Migration `0009_copy_demo_company_filters.sql` gives every read its company filter, and a new test in `normalized.test.ts` (a non-demo customer must not be copied, run as a role that skips row-level security) fails without it. The seed had not run on the step-06 branch since 0008, so nothing was copied wrongly.

## Testing in Claude and ChatGPT (2026-12-17)

I signed in to the deployed server, which made a new company in this step's own sign-in database, and seeded it on the `step-06` branch with `copy_demo_company` (11 customers, 11 products, 245 orders). Then in each client I listed my orders, asked for the next page and created an order for Chenab Wholesale with Basmati Rice 5kg. Screenshots: `claude.png` and `chatgpt.png`.

| Check | Result |
| --- | --- |
| Seed stays in my company | Each of the three companies on `step-06` (demo, my step-05 company, my step-06 company) had exactly 245 orders after seeding |
| Paging | Page 2 followed `next_cursor`: in ChatGPT page 1 ended at SO-01222 and page 2 started at SO-01221, nothing skipped or repeated |
| Order from Claude | SO-01246, 2 × Basmati Rice 5kg at PKR 1,450, `created_by` = my user, only in my company |
| Order from ChatGPT | SO-01247, 3 × Basmati Rice 5kg at PKR 1,450, `created_by` = my user, only in my company |
| No leak from the writes | My company has 247 orders; the other two still have 245 each |
| Hyperdrive in use | While I used the tools, `pg_stat_activity` on `step-06` showed three connections as `stockroom_app` with `application_name = 'Cloudflare Hyperdrive'`; the Worker holds no owner connection string |

### A bug the clients found: the model reads the text, not `structuredContent`

The first time in Claude, `list_orders` worked but `create_order` didn't: Claude said it had no `customer_id` for Chenab Wholesale and refused to guess one. It also had no cursor for page 2, so it made one up from the last order's date, which can skip or repeat orders when two share a date.

`list_orders` returned `customer_id` and `next_cursor` in `structuredContent`, and all 194 tests read `structuredContent`, so they passed. But the text reply, which is what Claude's model actually reads, had only the customer's name and "call again with cursor set to next_cursor", without the cursor itself.

The fix (`src/tools/list-orders.ts`): each line of the text now shows `(customer_id N)`, and when more orders match, the text ends with `cursor: <next_cursor>`. A new test in `test/list-and-summary.test.ts` reads only the text, checks both are there, and gets page 2 with the cursor copied out of the text (195 tests pass). After redeploying, Claude paged with the real cursor and created SO-01246 without help.

Lesson: test a tool the way the model sees it. Everything the model needs for its next call has to be in the text reply, not only in `structuredContent`.

### Not a bug: SO-01245

SO-01245 is dated 30 October but has the highest number in the demo data, so it shows on page 2, not page 1. It is the same in all three companies: the demo data has an order entered late, and the list is sorted by date, not by number.

## Reflection

- **What I learned:** This was a loaded step: a whole working database and how it works in production, how roles and privileges work, and what row-level security is.
- **What was hard and how I got past it:** Understanding roles and how privileges work was deceptively hard. At first I thought it would all be easy to grasp, but little made sense when I was the one deciding, so I kept asking Claude to drill me with questions and kept learning.
- **What I will learn next on my own:** I want to learn properly how Postgres works, in fact how it worked before the whole idea of delegating everything to AI came around.
