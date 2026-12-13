-- 0005: copying the demo company's data into a real company.
--
-- First, a fix. In 0001 the spreadsheet's key was row_no alone, so two companies could
-- never both have a "row 1". The company belongs in every key (book lesson 19.7), so the
-- key becomes (org_id, row_no). 0001 has already run on your dev branch, and a migration
-- that ran is history, so the fix is a new migration, not an edit to the old one.
alter table staging.flat_sales drop constraint flat_sales_pkey;
alter table staging.flat_sales add primary key (org_id, row_no);

-- copy_demo_company('<your org id>') copies the demo company's sales into your company,
-- so your signed-in account sees data. scripts/seed-my-company.ts calls it.
--
-- It copies by natural keys (email, names, order number), because the generated IDs are
-- new in the target company. "on conflict do nothing" makes it safe to run twice: rows
-- already copied are skipped. It copies the flat spreadsheet too, so the compare_designs
-- tool has both designs to compare for your company.
create function public.copy_demo_company(target_org_id text)
returns table (customers bigint, products bigint, orders bigint, order_items bigint)
language plpgsql
as $$
declare
	demo constant text := 'org_demo_stockroom';
begin
	if target_org_id is null or length(trim(target_org_id)) = 0 or target_org_id = demo then
		raise exception 'copy_demo_company needs your own company ID, not %', coalesce(target_org_id, 'null');
	end if;

	insert into staging.flat_sales
	select f.row_no, target_org_id, f.order_no, f.order_date, f.customer_name, f.customer_email,
		f.customer_city, f.product_name, f.product_category, f.unit_price, f.quantity
	from staging.flat_sales as f
	where f.org_id = demo
	on conflict do nothing;

	insert into public.customers (org_id, name, email, city)
	select target_org_id, c.name, c.email, c.city
	from public.customers as c
	where c.org_id = demo
	on conflict do nothing;

	insert into public.categories (org_id, name)
	select target_org_id, c.name
	from public.categories as c
	where c.org_id = demo
	on conflict do nothing;

	insert into public.products (org_id, category_id, name, list_price)
	select target_org_id, tc.category_id, p.name, p.list_price
	from public.products as p
	join public.categories as dc on dc.org_id = p.org_id and dc.category_id = p.category_id
	join public.categories as tc on tc.org_id = target_org_id and tc.name = dc.name
	where p.org_id = demo
	on conflict do nothing;

	insert into public.orders (org_id, order_no, customer_id, order_date)
	select target_org_id, o.order_no, tcu.customer_id, o.order_date
	from public.orders as o
	join public.customers as dcu on dcu.org_id = o.org_id and dcu.customer_id = o.customer_id
	join public.customers as tcu on tcu.org_id = target_org_id and tcu.email = dcu.email
	where o.org_id = demo
	on conflict do nothing;

	insert into public.order_items (org_id, order_id, product_id, quantity, unit_price)
	select target_org_id, tor.order_id, tp.product_id, i.quantity, i.unit_price
	from public.order_items as i
	join public.orders as dor on dor.org_id = i.org_id and dor.order_id = i.order_id
	join public.orders as tor on tor.org_id = target_org_id and tor.order_no = dor.order_no
	join public.products as dp on dp.org_id = i.org_id and dp.product_id = i.product_id
	join public.products as tp on tp.org_id = target_org_id and tp.name = dp.name
	where i.org_id = demo
	on conflict do nothing;

	return query select
		(select count(*) from public.customers as c where c.org_id = target_org_id),
		(select count(*) from public.products as p where p.org_id = target_org_id),
		(select count(*) from public.orders as o where o.org_id = target_org_id),
		(select count(*) from public.order_items as i where i.org_id = target_org_id);
end;
$$;
