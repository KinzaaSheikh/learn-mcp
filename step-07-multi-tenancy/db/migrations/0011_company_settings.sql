-- 0011: per-company settings (step 7, book lesson 19.11).
--
-- One row per company, read and written inside that company's transaction, like every other
-- business row. There is no shared default row: a company with no settings is told so, and an
-- admin sets them with update_company_settings. Settings are data, never instructions.
-- Workers KV caches a copy under org:<orgId>:settings; this table is the source of truth.
create table public.company_settings (
	org_id text primary key,
	-- An ISO 4217 currency code, such as PKR or USD.
	currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
	-- The month the company's financial year starts: 1 (January) to 12. Pakistan's starts in July.
	fiscal_year_start_month smallint not null check (fiscal_year_start_month between 1 and 12),
	-- The order total, in the company's currency, above which a sale counts as large.
	sales_threshold numeric(14, 2) not null check (sales_threshold >= 0),
	updated_by text not null,
	updated_at timestamptz not null default now()
);

alter table public.company_settings enable row level security;
alter table public.company_settings force row level security;
create policy tenant_isolation on public.company_settings as permissive for all to public
	using (org_id = current_setting('app.tenant_id', true))
	with check (org_id = current_setting('app.tenant_id', true));

-- The connector reads and writes its own company's row; it can't delete or truncate.
grant select, insert, update on public.company_settings to stockroom_app;
revoke truncate on public.company_settings from current_user, public;
