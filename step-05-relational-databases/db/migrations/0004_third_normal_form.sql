-- 0004: THIRD NORMAL FORM (3NF): the real tables, in the public schema.
--
-- The rule: the table is in 2NF, and no non-key column depends on ANOTHER non-key column.
-- Every fact depends on "the key, the whole key, and nothing but the key".
--
-- What breaks it in staging.orders_2nf, whose key is (org_id, order_no):
--   * customer_email and customer_city depend on the customer, not on the order:
--     order_no -> customer -> city. That chain is a "transitive dependency", and it is why
--     Karachi Foods could end up with two cities. The customer gets its own table, and the
--     order keeps only a pointer to it (a foreign key).
--
-- staging.products_2nf (product -> category name) is already in 3NF. We still give
-- categories their own table, a "lookup table": the category name is typed once, so no
-- product can be filed under "Spice" when everyone else uses "Spices", and renaming a
-- category is one update. That is a design choice beyond 3NF, not a rule of it.
--
-- The company is in every key (book lesson 19.7). Each primary key starts with org_id,
-- and each foreign key includes org_id, so a row can only ever point at a row of the SAME
-- company: Postgres refuses an order whose customer belongs to someone else.
--
-- Surrogate keys: customer_id, product_id and so on are numbers Postgres generates
-- ("identity" columns). Names and emails can change; an ID never does, so pointers to it
-- never break. The natural identifiers stay, with UNIQUE constraints, so there are no
-- duplicates either.

create table public.customers (
	org_id text not null check (length(org_id) > 0),
	customer_id bigint generated always as identity,
	name text not null check (length(trim(name)) > 0),
	email text not null check (email = lower(email) and email like '%_@_%._%'),
	city text not null check (length(trim(city)) > 0),
	primary key (org_id, customer_id),
	-- One customer record per email address, per company.
	unique (org_id, email)
);

create table public.categories (
	org_id text not null check (length(org_id) > 0),
	category_id bigint generated always as identity,
	name text not null check (length(trim(name)) > 0),
	primary key (org_id, category_id),
	unique (org_id, name)
);

create table public.products (
	org_id text not null check (length(org_id) > 0),
	product_id bigint generated always as identity,
	category_id bigint not null,
	name text not null check (length(trim(name)) > 0),
	-- Today's catalog price. What a customer actually paid is on order_items.
	list_price numeric(10, 2) not null check (list_price >= 0),
	primary key (org_id, product_id),
	unique (org_id, name),
	foreign key (org_id, category_id) references public.categories (org_id, category_id)
);

create table public.orders (
	org_id text not null check (length(org_id) > 0),
	order_id bigint generated always as identity,
	-- The order number people see on invoices, unique within the company.
	order_no text not null check (length(trim(order_no)) > 0),
	customer_id bigint not null,
	order_date date not null,
	primary key (org_id, order_id),
	unique (org_id, order_no),
	foreign key (org_id, customer_id) references public.customers (org_id, customer_id)
);

create table public.order_items (
	org_id text not null check (length(org_id) > 0),
	order_id bigint not null,
	product_id bigint not null,
	quantity integer not null check (quantity > 0),
	-- A COPY ON PURPOSE. Strictly, a product's price is a fact about the product, so 3NF
	-- would keep it only on products. But the price an order was SOLD at is a different
	-- fact: it must never change when the catalog price changes later. Sunflower Oil cost
	-- 2100.00 before June and 2250.00 after; an invoice from March must still say 2100.00.
	unit_price numeric(10, 2) not null check (unit_price >= 0),
	-- The order holds each product once, so (order, product) identifies a line.
	primary key (org_id, order_id, product_id),
	-- Deleting an order deletes its lines. Deleting a product that was sold is refused.
	foreign key (org_id, order_id) references public.orders (org_id, order_id) on delete cascade,
	foreign key (org_id, product_id) references public.products (org_id, product_id)
);

-- Moving the data out of the 2NF staging tables. -----------------------------------------

-- A customer is identified by email. Where the spreadsheet disagreed with itself (Karachi
-- Foods), the city and name on their most recent order win.
insert into public.customers (org_id, name, email, city)
select distinct on (org_id, lower(customer_email))
	org_id, customer_name, lower(customer_email), customer_city
from staging.orders_2nf
order by org_id, lower(customer_email), order_date desc, order_no desc;

insert into public.categories (org_id, name)
select distinct org_id, product_category
from staging.products_2nf;

-- The catalog price is the price on the product's most recent sale.
insert into public.products (org_id, category_id, name, list_price)
select p.org_id, c.category_id, p.product_name, latest.unit_price
from staging.products_2nf as p
join public.categories as c on c.org_id = p.org_id and c.name = p.product_category
cross join lateral (
	select l.unit_price
	from staging.order_lines_2nf as l
	join staging.orders_2nf as o on o.org_id = l.org_id and o.order_no = l.order_no
	where l.org_id = p.org_id and l.product_name = p.product_name
	order by o.order_date desc, o.order_no desc
	limit 1
) as latest;

insert into public.orders (org_id, order_no, customer_id, order_date)
select o.org_id, o.order_no, cu.customer_id, o.order_date
from staging.orders_2nf as o
join public.customers as cu on cu.org_id = o.org_id and cu.email = lower(o.customer_email);

insert into public.order_items (org_id, order_id, product_id, quantity, unit_price)
select l.org_id, o.order_id, p.product_id, l.quantity, l.unit_price
from staging.order_lines_2nf as l
join public.orders as o on o.org_id = l.org_id and o.order_no = l.order_no
join public.products as p on p.org_id = l.org_id and p.name = l.product_name;
