-- 0006: a least-privilege role for the Worker.
--
-- Two roles from now on:
--   * the owner role (neondb_owner on Neon) runs migrations and the seed script. It owns the
--     tables and can change the schema. Only scripts on your machine use it.
--   * stockroom_app, the connector role, is the only role the Worker (through Hyperdrive) uses.
--     It can read and write business rows, and nothing else: it can't create, alter, drop or
--     truncate a table, and it can't skip row-level security.
--
-- Why in SQL and not in the Neon console: a role made in the console, the API or
-- `neon roles create` joins neon_superuser, which has BYPASSRLS, so every row-level security
-- policy (step 6, prompt 6) would silently not apply to it. A role made with CREATE ROLE
-- doesn't join it. test/connector-role.test.ts fails if the role ever gets BYPASSRLS.
--
-- NOLOGIN here, and no password: a password in a migration would be committed to git. You
-- turn login on once per branch with `npm run db:connector`, which sets a random password
-- and writes the connection string to a git-ignored file.
--
-- A role belongs to the whole Postgres server (on Neon, to the branch), not to one database,
-- so this checks first: the tests create a new database on the same server every run.
--
-- A new role is NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION and NOBYPASSRLS unless
-- told otherwise; NOINHERIT also stops it using the rights of any role it is later granted.
-- Neon's owner role isn't a superuser, so it may not ALTER those attributes on an existing
-- role; if a role of this name already exists with a dangerous one, stop instead.
do $$
begin
	if not exists (select 1 from pg_roles where rolname = 'stockroom_app') then
		create role stockroom_app nologin noinherit;
	elsif exists (select 1 from pg_roles where rolname = 'stockroom_app'
			and (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication)) then
		raise exception 'stockroom_app already exists with more rights than a connector role may have';
	end if;
end
$$;

-- Business tables: read and write rows. No DELETE yet (no tool deletes), no TRUNCATE
-- (row-level security doesn't apply to it), no REFERENCES or TRIGGER.
grant usage on schema public to stockroom_app;
grant select, insert, update on public.customers, public.categories, public.products, public.orders, public.order_items
	to stockroom_app;
-- create_order inserts rows whose IDs are generated identity columns; identity columns
-- need no sequence grant for INSERT, so none is given.

-- The step-5 practice tables: read only, because describe_schema and compare_designs still
-- read them. Nothing writes to them from the Worker.
grant usage on schema staging to stockroom_app;
grant select on staging.flat_sales, staging.sales_1nf, staging.orders_2nf, staging.products_2nf, staging.order_lines_2nf
	to stockroom_app;

-- Functions are executable by PUBLIC by default. copy_demo_company is an owner-only seeding
-- job, so the connector role must not be able to call it.
revoke execute on function public.copy_demo_company(text) from public;

-- schema_migrations, the auth tables and everything else: no grant, so no access.
