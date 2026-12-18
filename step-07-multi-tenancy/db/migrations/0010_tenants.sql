-- 0010: the tenants table, where each company's data lives (step 7, TENANCY.md).
--
-- One row per company that is NOT on the default. A company with no row is on the shared
-- tier: the shared tables in this database, reached through the HYPERDRIVE binding, with
-- row-level security. An "enterprise" company has a row naming the Hyperdrive binding of its
-- own Neon database. The tenant router (src/tenant/router.ts) reads this row once per request
-- and picks the connection; no tool knows which one it got.
--
-- The router reads this table in the SHARED database, which is the directory. Every tenant
-- database runs the same numbered migrations, so the table also exists, empty, in each
-- dedicated database; nothing reads it there.
create table public.tenants (
	org_id text primary key,
	tier text not null check (tier in ('shared', 'enterprise')),
	-- The Worker binding name, never a connection string: the database's address and password
	-- stay in Hyperdrive.
	database_binding text,
	created_at timestamptz not null default now(),
	updated_at timestamptz not null default now(),
	-- A shared company names no database; an enterprise one must name a HYPERDRIVE_* binding.
	constraint tenants_binding_matches_tier check (
		(tier = 'shared' and database_binding is null)
		or (tier = 'enterprise' and database_binding ~ '^HYPERDRIVE_[A-Z0-9_]+$')
	)
);

-- Like every table keyed by company: row-level security forced, so the connector can read
-- only the row of the company set for its transaction, and never another company's tier.
alter table public.tenants enable row level security;
alter table public.tenants force row level security;
create policy tenant_isolation on public.tenants as permissive for all to public
	using (org_id = current_setting('app.tenant_id', true))
	with check (org_id = current_setting('app.tenant_id', true));

-- The connector only reads it. Moving a company between tiers is an operator's job
-- (npm run tenant:tier), done as the owner, never by a tool.
grant select on public.tenants to stockroom_app;
revoke truncate on public.tenants from current_user, public;
