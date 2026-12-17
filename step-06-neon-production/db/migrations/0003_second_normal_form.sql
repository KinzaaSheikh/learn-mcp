-- 0003: SECOND NORMAL FORM (2NF)
--
-- The rule: the table is in 1NF, and every non-key column depends on the WHOLE key, not
-- just part of it. (It only matters when the key has more than one column.)
--
-- What breaks it in staging.sales_1nf, whose key is (org_id, order_no, product_name):
--   * order_date, customer_name, customer_email, customer_city depend on the order alone
--     (org_id, order_no). They repeat on every line of the order.
--   * product_category depends on the product alone (org_id, product_name). It repeats on
--     every line that sells the product.
--   * Only unit_price and quantity depend on the whole key: this product, in this order.
--
-- The fix: one table for each part of the key, plus the lines that need the whole key.
create table staging.orders_2nf (
	org_id text not null,
	order_no text not null,
	order_date date not null,
	customer_name text not null,
	customer_email text not null,
	customer_city text not null,
	primary key (org_id, order_no)
);

create table staging.products_2nf (
	org_id text not null,
	product_name text not null,
	product_category text not null,
	primary key (org_id, product_name)
);

create table staging.order_lines_2nf (
	org_id text not null,
	order_no text not null,
	product_name text not null,
	unit_price numeric(10, 2) not null,
	quantity integer not null,
	primary key (org_id, order_no, product_name)
);

-- "select distinct" keeps one copy of each fact. If two lines of the same order disagreed
-- (say, two dates), the primary key would refuse the second copy and this migration would
-- fail and roll back: the database checks our claim that the date belongs to the order.
insert into staging.orders_2nf
select distinct org_id, order_no, order_date, customer_name, customer_email, customer_city
from staging.sales_1nf;

insert into staging.products_2nf
select distinct org_id, product_name, product_category
from staging.sales_1nf;

insert into staging.order_lines_2nf
select org_id, order_no, product_name, unit_price, quantity
from staging.sales_1nf;
