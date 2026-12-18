-- 0001: the messy spreadsheet, loaded as it is.
--
-- Stockroom's demo customer sent a year of sales as one big spreadsheet: one row per order
-- line, with the customer's and the product's details copied onto every row. We load it
-- unchanged into its own schema, `staging`, so the problems it has stay visible. The next
-- migrations normalize it (1NF, 2NF, 3NF) into proper tables in `public`.
--
-- Spreadsheets have no types, so unit_price and quantity are text here: a few rows put
-- several products in one cell ("Basmati Rice 5kg, Sunflower Oil 3L"), which needs text.
-- That is the first-normal-form problem prompt 5 fixes.
create schema if not exists staging;

create table staging.flat_sales (
	-- The spreadsheet's row number. It identifies a row, but says nothing about the data.
	row_no integer primary key,
	-- Which company this spreadsheet belongs to. Every business row carries the company
	-- (AGENTS.md, Multi-tenancy). 'org_demo_stockroom' is the demo company; a seed script
	-- in prompt 5 copies the data into your own company.
	org_id text not null,
	order_no text not null,
	order_date date not null,
	customer_name text not null,
	customer_email text not null,
	customer_city text not null,
	product_name text not null,
	product_category text not null,
	unit_price text not null,
	quantity text not null
);

-- A year of orders (2025-12-01 to 2026-11-29), made up but realistic: ten distributors and
-- shops across Pakistan, ten products, prices in PKR. The rows are generated with fixed
-- arithmetic rather than random(), so every database that runs this file gets the same
-- 480 rows and the tests can rely on the numbers.
insert into staging.flat_sales (
	row_no, org_id, order_no, order_date, customer_name, customer_email, customer_city,
	product_name, product_category, unit_price, quantity
)
with customers (c, name, email, city) as (
	values
		(0, 'Karachi Foods', 'karachifoods@example.com', 'Karachi'),
		(1, 'Lahore Traders', 'lahoretraders@example.com', 'Lahore'),
		(2, 'Indus Mart', 'indusmart@example.com', 'Hyderabad'),
		(3, 'Margalla Grocers', 'margallagrocers@example.com', 'Islamabad'),
		(4, 'Chenab Wholesale', 'chenabwholesale@example.com', 'Multan'),
		(5, 'Khyber Cash & Carry', 'khybercc@example.com', 'Peshawar'),
		(6, 'Faisal Super Store', 'faisalstore@example.com', 'Faisalabad'),
		(7, 'Sialkot Provisions', 'sialkotprovisions@example.com', 'Sialkot'),
		(8, 'Gwadar Fresh', 'gwadarfresh@example.com', 'Gwadar'),
		(9, 'Rawal Distributors', 'rawaldistributors@example.com', 'Rawalpindi')
),
-- raised_price: two products got a catalog price rise on 2026-06-01. Orders before that
-- date were sold at the old price, which is why an order line must keep its own price.
products (p, name, category, price, raised_price) as (
	values
		(0, 'Basmati Rice 5kg', 'Rice & Grains', 1450.00, null),
		(1, 'Sunflower Oil 3L', 'Cooking Oil', 2100.00, 2250.00),
		(2, 'Brown Sugar 1kg', 'Sugar & Sweeteners', 260.00, null),
		(3, 'Red Chilli Powder 200g', 'Spices', 340.00, null),
		(4, 'Black Tea 950g', 'Tea & Beverages', 1650.00, 1790.00),
		(5, 'Chickpeas 1kg', 'Pulses', 390.00, null),
		(6, 'Red Lentils 1kg', 'Pulses', 420.00, null),
		(7, 'Turmeric Powder 200g', 'Spices', 290.00, null),
		(8, 'Whole Wheat Flour 10kg', 'Rice & Grains', 1300.00, null),
		(9, 'Mango Juice 1L', 'Tea & Beverages', 310.00, null)
),
-- 240 orders, about one every day and a half, each with one to three lines.
orders as (
	select
		n,
		'SO-' || lpad((1000 + n)::text, 5, '0') as order_no,
		date '2025-12-01' + ((n - 1) * 365 / 240) as order_date,
		(n * 7) % 10 as c,
		1 + (n % 3) as line_count
	from generate_series(1, 240) as n
),
lines as (
	select o.*, k, (o.n * 3 + k * 4) % 10 as p, 1 + (o.n + k * 2) % 6 as qty
	from orders as o
	cross join generate_series(1, 3) as k
	where k <= o.line_count
)
select
	row_number() over (order by l.n, l.k),
	'org_demo_stockroom',
	l.order_no,
	l.order_date,
	cu.name,
	cu.email,
	-- Karachi Foods moved to Hyderabad in September 2026, and whoever kept the spreadsheet
	-- typed the new city on only some of the later rows. This is the update anomaly.
	case
		when cu.name = 'Karachi Foods' and l.order_date >= date '2026-09-01' and (l.n / 10) % 2 = 0 then 'Hyderabad'
		else cu.city
	end,
	pr.name,
	pr.category,
	to_char(
		case when pr.raised_price is not null and l.order_date >= date '2026-06-01' then pr.raised_price else pr.price end,
		'FM999990.00'
	),
	l.qty::text
from lines as l
join customers as cu using (c)
join products as pr using (p);

-- A customer who ordered only once, buying a product nobody else bought. Deleting this one
-- row would erase everything we know about both. This is the delete anomaly.
insert into staging.flat_sales values
	(481, 'org_demo_stockroom', 'SO-01241', '2026-03-14', 'Quetta Dry Fruits', 'quettadryfruits@example.com', 'Quetta',
		'Saffron 1g', 'Spices', '1200.00', '2');

-- Rows that put several products in one cell, as people often do in spreadsheets. A cell
-- holding a list breaks first normal form: you can't total, filter or join on it.
insert into staging.flat_sales values
	(482, 'org_demo_stockroom', 'SO-01242', '2026-04-02', 'Lahore Traders', 'lahoretraders@example.com', 'Lahore',
		'Basmati Rice 5kg, Sunflower Oil 3L', 'Rice & Grains, Cooking Oil', '1450.00, 2100.00', '4, 2'),
	(483, 'org_demo_stockroom', 'SO-01243', '2026-07-19', 'Margalla Grocers', 'margallagrocers@example.com', 'Islamabad',
		'Black Tea 950g, Brown Sugar 1kg, Mango Juice 1L', 'Tea & Beverages, Sugar & Sweeteners, Tea & Beverages', '1790.00, 260.00, 310.00', '3, 5, 12'),
	(484, 'org_demo_stockroom', 'SO-01244', '2026-08-23', 'Chenab Wholesale', 'chenabwholesale@example.com', 'Multan',
		'Chickpeas 1kg, Red Lentils 1kg', 'Pulses, Pulses', '390.00, 420.00', '10, 10'),
	(485, 'org_demo_stockroom', 'SO-01245', '2026-10-30', 'Gwadar Fresh', 'gwadarfresh@example.com', 'Gwadar',
		'Red Chilli Powder 200g, Turmeric Powder 200g', 'Spices, Spices', '340.00, 290.00', '6, 6');
