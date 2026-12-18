-- 0008: row-level security on every business table (book lessons 19.8 to 19.10).
--
-- Until now each query kept to one company because its SQL said "where org_id = $1". That
-- works until the first query that forgets. From here the database enforces it too:
--
--   * ENABLE ROW LEVEL SECURITY turns the policies on for the table.
--   * FORCE ROW LEVEL SECURITY applies them to the table's OWNER as well, who would otherwise
--     skip them. (Superusers and roles with BYPASSRLS still skip them; see NOTES.md for why
--     Neon's neondb_owner is one of those, and why the Worker never connects as it.)
--   * One policy per table, for ALL roles (TO public), for every command:
--       USING      decides which existing rows a query may see, update or delete;
--       WITH CHECK decides which rows it may write (insert, or the new version on update).
--     Both say: the row's company must be the company set for this transaction.
--
-- current_setting('app.tenant_id', true) returns null when no company is set (the "true" means
-- "missing is fine, don't raise"), and "org_id = null" is never true, so a query with no
-- company sees no rows and can write none: it fails closed. The company is set per
-- transaction by forTenant() in src/db/tenant.ts, with set_config('app.tenant_id', $1, true).
--
-- Every table with business rows gets it, the step-5 practice tables in staging included,
-- because they hold company rows too and compare_designs still reads them.
do $$
declare
	t text;
begin
	foreach t in array array[
		'public.customers', 'public.categories', 'public.products', 'public.orders',
		'public.order_items', 'public.order_counters',
		'staging.flat_sales', 'staging.sales_1nf', 'staging.orders_2nf',
		'staging.products_2nf', 'staging.order_lines_2nf'
	]
	loop
		execute format('alter table %s enable row level security', t);
		execute format('alter table %s force row level security', t);
		execute format(
			'create policy tenant_isolation on %s as permissive for all to public '
			'using (org_id = current_setting(''app.tenant_id'', true)) '
			'with check (org_id = current_setting(''app.tenant_id'', true))',
			t
		);
	end loop;
end
$$;

-- TRUNCATE ignores row-level security: it empties the whole table, every company's rows.
-- stockroom_app never had it; the owner has every right on its own tables, so it gives this
-- one up too. (An owner could grant it back to itself; test/data-matrix.test.ts checks
-- that neither role has it.)
revoke truncate on all tables in schema public, staging from current_user, public;

-- Lesson 19.10's other gaps, closed for the future as well as now:
--   * A SECURITY DEFINER function runs with its OWNER's rights, so one the connector could
--     call would let it act as the owner. There are none, and new functions are no longer
--     executable by everyone by default, so one can't appear for the connector by accident.
--   * A view runs with its owner's rights unless it is security_invoker, and a materialized
--     view is a copy with no policies at all. There are none; the matrix test fails if the
--     connector can ever read one.
alter default privileges in schema public, staging revoke execute on functions from public;

-- copy_demo_company copies one company's rows into another. Under FORCE, an owner without
-- BYPASSRLS sees only the company set for the transaction, so the function now does what
-- every other caller does: it sets the company. First the demo company, to read its rows into
-- temporary tables (which have no policies and vanish at commit); then the target company, to
-- insert them. At the end it puts back whatever company was set before.
create or replace function public.copy_demo_company(target_org_id text)
returns table (customers bigint, products bigint, orders bigint, order_items bigint)
language plpgsql
as $$
declare
	demo constant text := 'org_demo_stockroom';
	previous text := current_setting('app.tenant_id', true);
begin
	if target_org_id is null or length(trim(target_org_id)) = 0 or target_org_id = demo then
		raise exception 'copy_demo_company needs your own company ID, not %', coalesce(target_org_id, 'null');
	end if;

	-- 1. Read the demo company's rows, as the demo company.
	perform set_config('app.tenant_id', demo, true);
	create temporary table demo_flat on commit drop as
		select * from staging.flat_sales;
	create temporary table demo_customers on commit drop as
		select name, email, city from public.customers;
	create temporary table demo_categories on commit drop as
		select name from public.categories;
	create temporary table demo_products on commit drop as
		select p.name, c.name as category, p.list_price
		from public.products p join public.categories c on c.org_id = p.org_id and c.category_id = p.category_id;
	create temporary table demo_orders on commit drop as
		select o.order_no, cu.email, o.order_date
		from public.orders o join public.customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id;
	create temporary table demo_lines on commit drop as
		select o.order_no, p.name as product, i.quantity, i.unit_price
		from public.order_items i
		join public.orders o on o.org_id = i.org_id and o.order_id = i.order_id
		join public.products p on p.org_id = i.org_id and p.product_id = i.product_id;

	-- 2. Write them as the target company. Natural keys (email, names, order number) match
	--    them up, because the generated IDs are new; "on conflict do nothing" makes it safe
	--    to run twice.
	perform set_config('app.tenant_id', target_org_id, true);

	insert into staging.flat_sales
	select f.row_no, target_org_id, f.order_no, f.order_date, f.customer_name, f.customer_email,
		f.customer_city, f.product_name, f.product_category, f.unit_price, f.quantity
	from demo_flat as f
	on conflict do nothing;

	insert into public.customers (org_id, name, email, city)
	select target_org_id, d.name, d.email, d.city from demo_customers d
	on conflict do nothing;

	insert into public.categories (org_id, name)
	select target_org_id, d.name from demo_categories d
	on conflict do nothing;

	insert into public.products (org_id, category_id, name, list_price)
	select target_org_id, c.category_id, d.name, d.list_price
	from demo_products d
	join public.categories c on c.org_id = target_org_id and c.name = d.category
	on conflict do nothing;

	insert into public.orders (org_id, order_no, customer_id, order_date)
	select target_org_id, d.order_no, cu.customer_id, d.order_date
	from demo_orders d
	join public.customers cu on cu.org_id = target_org_id and cu.email = d.email
	on conflict do nothing;

	insert into public.order_items (org_id, order_id, product_id, quantity, unit_price)
	select target_org_id, o.order_id, p.product_id, d.quantity, d.unit_price
	from demo_lines d
	join public.orders o on o.org_id = target_org_id and o.order_no = d.order_no
	join public.products p on p.org_id = target_org_id and p.name = d.product
	on conflict do nothing;

	drop table demo_flat, demo_customers, demo_categories, demo_products, demo_orders, demo_lines;

	return query select
		(select count(*) from public.customers as c where c.org_id = target_org_id),
		(select count(*) from public.products as p where p.org_id = target_org_id),
		(select count(*) from public.orders as o where o.org_id = target_org_id),
		(select count(*) from public.order_items as i where i.org_id = target_org_id);

	perform set_config('app.tenant_id', coalesce(previous, ''), true);
end;
$$;
-- Still owner-only: CREATE OR REPLACE keeps the earlier REVOKE, but say it again to be sure.
revoke execute on function public.copy_demo_company(text) from public;
