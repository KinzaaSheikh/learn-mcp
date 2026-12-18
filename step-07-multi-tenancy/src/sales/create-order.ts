import type { Client } from "pg";

/**
 * Creating an order: the server's first write to the business database.
 *
 * Everything happens in ONE transaction: check the customer and the products, take the next
 * order number from the company's counter, insert the order, insert its lines. The caller
 * runs this inside forTenant(), which opens that transaction, sets the company and commits; if
 * any step here throws, forTenant rolls back all of them, the counter included, so there is
 * never an order without lines, a line without an order, or a used-up order number.
 *
 * Every statement filters on org_id = $1, the caller's company from the verified token.
 */

export type NewOrder = {
	customerId: number;
	orderDate: string;
	items: { product: string; quantity: number }[];
};

export type CreatedOrder = {
	order_id: number;
	order_no: string;
	order_date: string;
	customer_id: number;
	customer: string;
	items: { product_id: number; product: string; quantity: number; unit_price: string; line_total: string }[];
	total: string;
};

/**
 * A reason the order can't be created that the user can fix (an unknown customer or product).
 * Thrown inside the transaction so it rolls back, then turned into a recoverable tool error.
 */
export class OrderRejected extends Error {}

/** Order numbers look like SO-01241: the counter's number, at least five digits. */
export function formatOrderNo(n: number): string {
	return `SO-${String(n).padStart(5, "0")}`;
}

/** A LIKE pattern that matches `text` anywhere, with %, _ and \ in it taken literally. */
function contains(text: string): string {
	return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** Must run inside a transaction: forTenant() in the tool, a test's own BEGIN ... ROLLBACK. */
export async function createOrder(client: Client, orgId: string, userId: string, order: NewOrder): Promise<CreatedOrder> {
	// 1. The customer. The same message whether it doesn't exist or belongs to another company,
	//    so the reply can't be used to find out which IDs other companies have (lesson 19.10).
	const customer = await client.query<{ name: string }>("select name from customers where org_id = $1 and customer_id = $2", [orgId, order.customerId]);
	if (customer.rows.length === 0) {
		throw new OrderRejected(
			`No customer with customer_id ${order.customerId} was found. Find the customer's ID with list_orders (filter by part of their name; each order shows its customer_id), then try again. Nothing was saved.`,
		);
	}

	// 2. The products, matched by exact name, ignoring case (names are unique per company).
	const wanted = order.items.map((i) => i.product.toLowerCase());
	const products = await client.query<{ product_id: string; name: string }>(
		"select product_id::text, name from products where org_id = $1 and lower(name) = any($2::text[])",
		[orgId, wanted],
	);
	const byName = new Map(products.rows.map((p) => [p.name.toLowerCase(), p]));
	const missing = order.items.filter((i) => !byName.has(i.product.toLowerCase())).map((i) => i.product);
	if (missing.length > 0) {
		// Suggest products whose names share a word with what was asked for, so the model can
		// correct a near miss ("sunflower oil" for "Sunflower Oil 3L") without guessing.
		const words = [...new Set(missing.flatMap((m) => m.toLowerCase().split(/\s+/)).filter((w) => w.length >= 3))];
		const similar =
			words.length === 0
				? []
				: (
						await client.query<{ name: string }>(
							// ESCAPE can't follow ILIKE ANY(...), so each pattern is matched in its own ILIKE.
							`select name from products
							where org_id = $1 and exists (select 1 from unnest($2::text[]) as w (pattern) where name ilike w.pattern escape '\\')
							order by name limit 8`,
							[orgId, words.map(contains)],
						)
					).rows.map((r) => r.name);
		throw new OrderRejected(
			`No product named ${missing.map((m) => `"${m}"`).join(", ")} was found.` +
				(similar.length > 0 ? ` Products with similar names: ${similar.join("; ")}.` : "") +
				" Use the exact product name and try again. Nothing was saved.",
		);
	}

	// 3. The next order number for this company. The first order of a company that has none
	//    creates its counter; it starts after the highest SO- number the company already has
	//    (its demo or imported orders), and greatest() keeps it there even if orders were
	//    copied in after the counter was made. UPDATE locks this company's row until COMMIT.
	const counter = await client.query<{ last_no: number }>(
		`insert into order_counters (org_id, last_no)
		values ($1, (
			select coalesce(max(substring(order_no from '^SO-(\\d+)$')::int), 0) + 1
			from orders where org_id = $1
		))
		on conflict (org_id) do update set last_no = greatest(order_counters.last_no, excluded.last_no - 1) + 1
		returning last_no`,
		[orgId],
	);
	const orderNo = formatOrderNo(counter.rows[0]!.last_no);

	// 4. The order.
	const inserted = await client.query<{ order_id: string }>(
		`insert into orders (org_id, order_no, customer_id, order_date, created_by)
		values ($1, $2, $3, $4, $5)
		returning order_id::text`,
		[orgId, orderNo, order.customerId, order.orderDate, userId],
	);
	const orderId = inserted.rows[0]!.order_id;

	// 5. Its lines, in one statement. unit_price is COPIED from the product's list_price now, as
	//    designed in step 5: the price the order was sold at must not change when the catalog
	//    price changes later.
	const ids = order.items.map((i) => byName.get(i.product.toLowerCase())!.product_id);
	const lines = await client.query<{ product_id: string; product: string; quantity: number; unit_price: string; line_total: string }>(
		`with added as (
			insert into order_items (org_id, order_id, product_id, quantity, unit_price)
			select $1, $2::bigint, p.product_id, x.quantity, p.list_price
			from unnest($3::bigint[], $4::int[]) with ordinality as x (product_id, quantity, pos)
			join products p on p.org_id = $1 and p.product_id = x.product_id
			order by x.pos
			returning product_id, quantity, unit_price
		)
		select a.product_id::text, p.name as product, a.quantity, a.unit_price::text,
			(a.quantity * a.unit_price)::numeric(12, 2)::text as line_total
		from added a
		join products p on p.org_id = $1 and p.product_id = a.product_id
		order by p.name`,
		[orgId, orderId, ids, order.items.map((i) => i.quantity)],
	);
	// Defence in depth: every line must have gone in. If not, throwing rolls back the order too.
	if (lines.rows.length !== order.items.length) throw new Error("create_order: not every order line was inserted");

	const items = lines.rows.map((l) => ({ ...l, product_id: Number(l.product_id) }));
	const total = items.reduce((sum, l) => sum + Math.round(Number(l.line_total) * 100), 0);
	return {
		order_id: Number(orderId),
		order_no: orderNo,
		order_date: order.orderDate,
		customer_id: order.customerId,
		customer: customer.rows[0]!.name,
		items,
		total: (total / 100).toFixed(2),
	};
}
