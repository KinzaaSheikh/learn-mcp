-- 0009: copy_demo_company filters on the company by itself again.
--
-- The 0008 version read the demo company's rows with no "where org_id = demo", relying on
-- row-level security to hide everyone else's. That is the planted bug 3 from step 6 (a query
-- with no company filter) in our own seed function, and it matters on Neon: neondb_owner has
-- BYPASSRLS, so run there, the function would have copied EVERY company's rows into yours.
-- The tests caught it as a flaky failure when the seed ran as the test superuser (which also
-- skips row-level security) while other test files were adding companies.
--
-- 0008 has already run on the step-06 branches, and an applied migration is history, so the
-- fix is this new file. Every read now says which company it means; row-level security is the
-- second guard, not the only one.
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
		select * from staging.flat_sales where org_id = demo;
	create temporary table demo_customers on commit drop as
		select name, email, city from public.customers where org_id = demo;
	create temporary table demo_categories on commit drop as
		select name from public.categories where org_id = demo;
	create temporary table demo_products on commit drop as
		select p.name, c.name as category, p.list_price
		from public.products p join public.categories c on c.org_id = p.org_id and c.category_id = p.category_id
		where p.org_id = demo;
	create temporary table demo_orders on commit drop as
		select o.order_no, cu.email, o.order_date
		from public.orders o join public.customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
		where o.org_id = demo;
	create temporary table demo_lines on commit drop as
		select o.order_no, p.name as product, i.quantity, i.unit_price
		from public.order_items i
		join public.orders o on o.org_id = i.org_id and o.order_id = i.order_id
		join public.products p on p.org_id = i.org_id and p.product_id = i.product_id
		where i.org_id = demo;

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
