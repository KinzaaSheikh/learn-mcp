-- 0007: what create_order needs.
--
-- 1. A per-company order-number counter.
--
-- Order numbers (SO-01241) are what people see on invoices, unique within a company, and
-- they should have no gaps. A Postgres sequence would leave gaps: it hands out a number even
-- when the transaction that asked for it then fails, and never takes it back. A counter row
-- updated INSIDE the order's transaction is rolled back with it, so a failed order uses no
-- number. UPDATE locks the company's counter row until commit, so two orders created at the
-- same moment take turns and get different numbers; other companies have their own row and
-- never wait.
--
-- The company is the key, like every business table (book lesson 19.7), and the table gets the
-- same row-level security as the others in prompt 6, so one company can't read or move
-- another's counter.
create table public.order_counters (
	org_id text primary key check (length(org_id) > 0),
	-- The last order number handed out, as a number: 1241 for SO-01241.
	last_no integer not null check (last_no >= 0)
);

-- 2. Who created each order. Orders imported in step 5 have none, so it may be null.
alter table public.orders add column created_by text check (created_by is null or length(created_by) > 0);

-- The connector role creates orders and moves the counter; it never deletes either.
grant select, insert, update on public.order_counters to stockroom_app;
