-- 0002: FIRST NORMAL FORM (1NF)
--
-- The rule: every cell holds ONE value of one type, and there are no repeating groups.
--
-- What breaks it in staging.flat_sales:
--   * product_name, product_category, unit_price and quantity: four rows hold a LIST in one
--     cell ("Basmati Rice 5kg, Sunflower Oil 3L" with quantities "4, 2"). You can't add up a
--     quantity of "4, 2" or join "Black Tea 950g, Brown Sugar 1kg" to a product.
--   * unit_price and quantity are text, so Postgres can't check or add them.
--
-- The fix: one row per product per order, each value split out and given a real type.
-- The key is now (org_id, order_no, product_name): an order holds each product once.
create table staging.sales_1nf (
	org_id text not null,
	order_no text not null,
	order_date date not null,
	customer_name text not null,
	customer_email text not null,
	customer_city text not null,
	product_name text not null,
	product_category text not null,
	unit_price numeric(10, 2) not null,
	quantity integer not null,
	primary key (org_id, order_no, product_name)
);

-- unnest() with four arrays walks the four lists side by side: the first product goes with
-- the first category, price and quantity, and so on. A one-product row is a list of one.
insert into staging.sales_1nf
select
	f.org_id,
	f.order_no,
	f.order_date,
	f.customer_name,
	f.customer_email,
	f.customer_city,
	trim(item.product_name),
	trim(item.product_category),
	trim(item.unit_price)::numeric(10, 2),
	trim(item.quantity)::integer
from staging.flat_sales as f
cross join lateral unnest(
	string_to_array(f.product_name, ','),
	string_to_array(f.product_category, ','),
	string_to_array(f.unit_price, ','),
	string_to_array(f.quantity, ',')
) as item (product_name, product_category, unit_price, quantity);
