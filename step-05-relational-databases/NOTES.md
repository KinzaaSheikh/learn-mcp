# Step 05 notes: Relational databases and normal forms with Neon

Live MCP endpoint: https://learn-mcp-step-05.bad-mcp.workers.dev/mcp (deployed 2026-12-13)

The server keeps sign-in data in D1 and moves business data to Neon Postgres. Each step has its own Neon branch: `step-05` for the deployed server, and `dev` (made from `step-05`) for trying things.

## From one messy spreadsheet to five tables

Stockroom's demo customer sent a year of sales as one spreadsheet. Migration `0001` loads it unchanged into `staging.flat_sales`: 485 rows, one per order line, with the customer's name, email and city and the product's name, category and price repeated on every row.

The flat table has three anomalies (rerun them with `npm run sql -- db/demo/anomalies.sql`):

| Anomaly | What happens in `flat_sales` |
| --- | --- |
| Update | Karachi Foods moved to Hyderabad, but only 6 of its 48 rows were updated, so it has two cities. |
| Insert | A new product, Pink Salt 800g, can't be added until someone buys it: `order_no` can't be empty. |
| Delete | Deleting Quetta Dry Fruits' only order also deletes the only record of that customer and of Saffron 1g. |

All three have one cause: **the same fact is stored in many places, or a fact is stored only as a side effect of another one.** Normalization gives each fact one home.

### First normal form (1NF), migration `0002`

**Rule:** every cell holds one value of one type, and there are no repeating groups.

**What broke it:** `product_name`, `product_category`, `unit_price` and `quantity` held lists in four rows (`"Basmati Rice 5kg, Sunflower Oil 3L"` with quantities `"4, 2"`), and price and quantity were text.

**Fix:** `staging.sales_1nf` has one row per product per order, with `numeric` prices and `integer` quantities. 485 rows became 490. Its key is `(org_id, order_no, product_name)`.

### Second normal form (2NF), migration `0003`

**Rule:** in 1NF, and every non-key column depends on the *whole* key, not part of it.

**What broke it:** with the key `(org_id, order_no, product_name)`:

- `order_date`, `customer_name`, `customer_email` and `customer_city` depend on the order alone.
- `product_category` depends on the product alone.
- Only `unit_price` and `quantity` need the whole key.

**Fix:** `staging.orders_2nf` (key: the order), `staging.products_2nf` (key: the product) and `staging.order_lines_2nf` (key: order and product). The primary keys checked the claim as the data moved: if two lines of one order had disagreed about the date, the migration would have failed.

### Third normal form (3NF), migration `0004`

**Rule:** in 2NF, and no non-key column depends on another non-key column (no "transitive" dependency).

**What broke it:** in `orders_2nf`, `customer_email` and `customer_city` depend on the customer, not on the order: `order_no -> customer -> city`. That chain is exactly how Karachi Foods got two cities.

**Fix:** customers get their own table, and an order keeps only a pointer (a foreign key) to its customer. Karachi Foods now has one row, with the city from its latest order (Hyderabad).

Categories get their own lookup table too. Strictly, `product -> category name` was already 3NF. The separate table means each category name is typed once, so a product can't be filed under "Spice" when the rest use "Spices", and a rename is one update.

Final tables in `public`: `customers` (11), `categories` (6), `products` (11), `orders` (245) and `order_items` (490).

### The copy we keep on purpose

`order_items.unit_price` repeats a price that also lives on `products.list_price`, which looks like the duplication we just removed. It is a *different fact*, though: the price the line was **sold** at, frozen at the time of sale. Sunflower Oil's catalog price rose from 2100.00 to 2250.00 in June. An order from December 2025 must still say 2100.00, or every old invoice and revenue report would change whenever the catalog does.

## The company is in every key

Every row has an `org_id`, the company from step 4's sign-in. Following book lesson 19.7:

- Every primary key starts with the company: `(org_id, customer_id)`, `(org_id, order_id)`, and so on.
- Every foreign key includes it: an order's `(org_id, customer_id)` must match a customer with the **same** `org_id`. Postgres refuses an order that points at another company's customer (`orders_org_id_customer_id_fkey`), and a test proves it.
- Every UNIQUE rule is per company: two companies can both have a customer `karachifoods@example.com`, or an order `SO-01001`.

Other constraints: NOT NULL on every column, `CHECK (quantity > 0)`, `CHECK (unit_price >= 0)` and `CHECK (list_price >= 0)`, lower-case emails, and no blank names.

## ER diagram

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "sold as"
    categories ||--o{ products : groups

    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email "unique per company"
        text city
    }
    categories {
        text org_id PK
        bigint category_id PK
        text name "unique per company"
    }
    products {
        text org_id PK
        bigint product_id PK
        bigint category_id FK
        text name "unique per company"
        numeric list_price "today's price"
    }
    orders {
        text org_id PK
        bigint order_id PK
        text order_no "unique per company"
        bigint customer_id FK
        date order_date
    }
    order_items {
        text org_id PK
        bigint order_id PK, FK
        bigint product_id PK, FK
        integer quantity
        numeric unit_price "copy on purpose: the price sold at"
    }
```

## Demo data and seeding your own company

The sample data belongs to a demo company, `org_demo_stockroom`. To see it when signed in, copy it into your own company:

1. Connect the server in Claude or ChatGPT, and ask it to run `who_am_i` to get your company ID (`orgId`).
2. Run `npm run seed -- <your orgId>`. It calls the database function `copy_demo_company`, added in migration `0005`, and prints what your company now has. Running it twice is safe.

Migration `0005` also fixed a key: `0001` keyed `flat_sales` on `row_no` alone, so two companies couldn't both have a row 1. It is now `(org_id, row_no)`. Because `0001` had already run, the fix went in a new migration, not an edit.

## Commands

| Command | What it does |
| --- | --- |
| `npm run migrate` | Applies new files in `db/migrations/` to the database in `.dev.vars` (the dev branch) |
| `npm run sql -- <file>` | Runs a SQL file statement by statement and prints each result |
| `npm run seed -- <orgId>` | Copies the demo company's data into your company |
| `npm run db:test:start` | Starts the throwaway Postgres in Docker that `npm test` uses |
| `npm test` | Runs every test against a brand-new test database, then drops it |

## Reflection

- **What I learned:** I learned how to add proper database and connect with Neon db.
- **What was hard and how I got past it:** Testing was trickier, but I stayed focused on getting the step done right and managed to get it done.
- **What I will learn next on my own:** I need to understand how databases work better, I am forgetting some of the stuff.
