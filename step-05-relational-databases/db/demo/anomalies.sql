-- The three anomalies of the flat staging.flat_sales table. Run with: npm run sql -- db/demo/anomalies.sql
-- Every change below is inside begin ... rollback, so the table is the same afterwards.

-- 1. UPDATE ANOMALY: one fact (Karachi Foods' city) is stored on many rows, so the rows can
--    disagree. Someone updated only some of them when the customer moved.
select customer_city, count(*) as rows
from staging.flat_sales
where customer_name = 'Karachi Foods'
group by customer_city
order by customer_city;

--    Fixing it means updating every copy. Update just one order (the natural thing to do)
--    and the customer has even more versions of the truth.
begin;
update staging.flat_sales set customer_email = 'accounts@example.com'
where customer_name = 'Karachi Foods' and order_no = 'SO-01010';
select customer_email, count(*) as rows
from staging.flat_sales
where customer_name = 'Karachi Foods'
group by customer_email;
rollback;

-- 2. INSERT ANOMALY: Stockroom adds a new product, Pink Salt 800g, to its catalogue. Nobody has
--    bought it yet, so there is no order line to put it on. The table only accepts a row with an
--    order, a date and a customer, so the product can't be recorded without inventing a sale.
begin;
insert into staging.flat_sales (row_no, org_id, product_name, product_category, unit_price)
values (999, 'org_demo_stockroom', 'Pink Salt 800g', 'Spices', '180.00');
rollback;

-- 3. DELETE ANOMALY: Quetta Dry Fruits cancels its only order. Deleting that one row also
--    deletes the only record of the customer AND of the product Saffron 1g.
begin;
select
	(select count(*) from staging.flat_sales where customer_name = 'Quetta Dry Fruits') as quetta_rows_before,
	(select count(*) from staging.flat_sales where product_name = 'Saffron 1g') as saffron_rows_before;
delete from staging.flat_sales where order_no = 'SO-01241';
select
	(select count(*) from staging.flat_sales where customer_name = 'Quetta Dry Fruits') as quetta_rows_after,
	(select count(*) from staging.flat_sales where product_name = 'Saffron 1g') as saffron_rows_after;
rollback;
