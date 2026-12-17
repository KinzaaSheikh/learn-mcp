import type { Client } from "pg";

/**
 * The SQL behind list_orders and get_sales_summary. Like src/sales/questions.ts, every
 * statement is fixed text with values bound as parameters, every query filters on
 * org_id = $1 (the caller's company from the verified token), and every join matches
 * org_id too. Row-level security (prompt 6) will enforce the same thing a second time.
 */

export type OrderFilters = {
	/** First order date to include, YYYY-MM-DD. */
	from?: string;
	/** Last order date to include, YYYY-MM-DD. */
	to?: string;
	/** Part of the customer's name, any case. */
	customer?: string;
	/** Part of a product's name, any case: orders that contain such a product. */
	product?: string;
};

/** A LIKE pattern that matches `text` anywhere, with %, _ and \ in it taken literally. */
function contains(text: string | undefined): string | null {
	if (text === undefined) return null;
	return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

// The filters, as SQL. $2 to $5 are from, to, customer and product; a null parameter means
// "no filter", so one fixed statement serves every combination.
const FILTERS = `
	o.org_id = $1
	and ($2::date is null or o.order_date >= $2::date)
	and ($3::date is null or o.order_date <= $3::date)
	and ($4::text is null or cu.name ilike $4 escape '\\')
	and ($5::text is null or exists (
		select 1
		from order_items pi
		join products p on p.org_id = pi.org_id and p.product_id = pi.product_id
		where pi.org_id = o.org_id and pi.order_id = o.order_id and p.name ilike $5 escape '\\'
	))`;

function filterParams(orgId: string, f: OrderFilters): (string | null)[] {
	return [orgId, f.from ?? null, f.to ?? null, contains(f.customer), contains(f.product)];
}

// ---------------------------------------------------------------------------------------
// Cursor pagination
//
// Orders are listed newest first, by (order_date desc, order_id desc): order_id breaks ties
// between orders on the same day, so the order is total and no row is skipped or repeated.
// The cursor is the last row's (date, id), so the next page is "everything after it". This
// is keyset pagination: unlike OFFSET, it stays fast on page 500, and a new order arriving
// between pages doesn't shift the rest by one.
//
// The cursor also carries the filters it was made for, so a cursor from one search can't
// be used with another. It is base64url JSON: opaque to the model, but not a secret, and
// it can't reach another company, because the company still comes from the token.
// ---------------------------------------------------------------------------------------

type CursorPayload = { d: string; id: number; f: OrderFilters };

function sameFilters(a: OrderFilters, b: OrderFilters): boolean {
	return a.from === b.from && a.to === b.to && a.customer === b.customer && a.product === b.product;
}

export function encodeCursor(lastDate: string, lastId: number, filters: OrderFilters): string {
	const payload: CursorPayload = { d: lastDate, id: lastId, f: filters };
	return btoa(JSON.stringify(payload)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Reads a cursor back. Returns a reason instead of throwing, so the tool can explain it. */
export function decodeCursor(cursor: string, filters: OrderFilters): { date: string; id: number } | { error: string } {
	let payload: CursorPayload;
	try {
		const base64 = cursor.replace(/-/g, "+").replace(/_/g, "/");
		payload = JSON.parse(atob(base64)) as CursorPayload;
	} catch {
		return { error: "That cursor isn't one list_orders made. Leave cursor out to start from the first page." };
	}
	if (typeof payload?.d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(payload.d) || !Number.isSafeInteger(payload.id) || typeof payload.f !== "object") {
		return { error: "That cursor isn't one list_orders made. Leave cursor out to start from the first page." };
	}
	if (!sameFilters(payload.f ?? {}, filters)) {
		return { error: "That cursor belongs to a search with different filters. Repeat the same filters with it, or leave cursor out to start again." };
	}
	return { date: payload.d, id: payload.id };
}

// ---------------------------------------------------------------------------------------
// list_orders
// ---------------------------------------------------------------------------------------

export type OrderRow = {
	order_id: number;
	order_no: string;
	order_date: string;
	customer_id: number;
	customer: string;
	items: number;
	total: string;
};

type OrderRowRaw = Omit<OrderRow, "order_id" | "customer_id"> & { order_id: string; customer_id: string };

export type OrderPage = { orders: OrderRow[]; nextCursor: string | null; matching: number };

export async function listOrders(
	client: Client,
	orgId: string,
	filters: OrderFilters,
	limit: number,
	after: { date: string; id: number } | null,
): Promise<OrderPage> {
	// One row more than asked for tells us whether another page exists, without a count.
	const page = await client.query<OrderRowRaw>(
		`select o.order_id::text, o.order_no, o.order_date::text, cu.customer_id::text, cu.name as customer,
			count(*)::int as items,
			sum(i.quantity * i.unit_price)::numeric(12, 2)::text as total
		from orders o
		join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
		join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
		where ${FILTERS}
			and ($6::date is null or (o.order_date, o.order_id) < ($6::date, $7::bigint))
		group by o.org_id, o.order_id, o.order_no, o.order_date, cu.customer_id, cu.name
		order by o.order_date desc, o.order_id desc
		limit $8`,
		[...filterParams(orgId, filters), after?.date ?? null, after?.id ?? null, limit + 1],
	);
	// How many orders match in all, so the reply can say "20 of 245".
	const count = await client.query<{ n: number }>(
		`select count(*)::int as n
		from orders o
		join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
		where ${FILTERS}`,
		filterParams(orgId, filters),
	);

	// bigint arrives as text (it can exceed JavaScript's safe integers in general); these IDs
	// are small generated numbers, so a number is the friendlier shape for the model.
	const rows = page.rows.slice(0, limit).map((r) => ({ ...r, order_id: Number(r.order_id), customer_id: Number(r.customer_id) }));
	const last = rows.at(-1);
	const nextCursor = page.rows.length > limit && last ? encodeCursor(last.order_date, last.order_id, filters) : null;
	return { orders: rows, nextCursor, matching: count.rows[0]?.n ?? 0 };
}

// ---------------------------------------------------------------------------------------
// get_sales_summary
//
// The same revenue rule as answer_business_question (quantity * unit_price from
// order_items: the price each line was sold at) and the same joins as its monthly_revenue,
// top_products and best_customers questions, plus a date range. test/list-and-summary.test.ts
// checks the month totals match monthly_revenue exactly.
// ---------------------------------------------------------------------------------------

export const GROUP_BY = ["month", "product", "customer"] as const;
export type GroupBy = (typeof GROUP_BY)[number];

export type SummaryRow = { key: string; detail: string | null; orders: number; units: number; revenue: string };
export type Summary = { rows: SummaryRow[]; groups: number; orders: number; units: number; revenue: string };

// What each grouping groups by. Fixed text chosen by an enum, never from input.
const GROUPINGS: Record<GroupBy, { key: string; detail: string; group: string; order: string; join: string }> = {
	month: {
		key: "to_char(o.order_date, 'YYYY-MM')",
		detail: "null::text",
		group: "to_char(o.order_date, 'YYYY-MM')",
		order: "key",
		join: "",
	},
	product: {
		key: "p.name",
		detail: "c.name",
		group: "p.product_id, p.name, c.name",
		order: "sum(i.quantity * i.unit_price) desc, key",
		join: `join products p on p.org_id = i.org_id and p.product_id = i.product_id
			join categories c on c.org_id = p.org_id and c.category_id = p.category_id`,
	},
	customer: {
		key: "cu.name",
		detail: "cu.city",
		group: "cu.customer_id, cu.name, cu.city",
		order: "sum(i.quantity * i.unit_price) desc, key",
		join: "",
	},
};

export async function salesSummary(client: Client, orgId: string, groupBy: GroupBy, range: { from?: string; to?: string }, limit: number): Promise<Summary> {
	const g = GROUPINGS[groupBy];
	const params = [orgId, range.from ?? null, range.to ?? null];
	const where = `o.org_id = $1
		and ($2::date is null or o.order_date >= $2::date)
		and ($3::date is null or o.order_date <= $3::date)`;
	// Months are returned in full (oldest first); products and customers are the top `limit`.
	const rows = await client.query<SummaryRow>(
		`select ${g.key} as key, ${g.detail} as detail,
			count(distinct o.order_id)::int as orders,
			sum(i.quantity)::int as units,
			sum(i.quantity * i.unit_price)::numeric(12, 2)::text as revenue
		from orders o
		join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
		join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
		${g.join}
		where ${where}
		group by ${g.group}
		order by ${g.order}
		${groupBy === "month" ? "" : "limit $4"}`,
		groupBy === "month" ? params : [...params, limit],
	);
	// Totals for the whole range, and how many groups there are in all, so the model can
	// say "top 10 of 37 customers, 61% of revenue" without fetching everything.
	const totals = await client.query<{ groups: number; orders: number; units: number; revenue: string }>(
		`select (select count(*)::int from (
				select 1
				from orders o
				join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
				join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
				${g.join}
				where ${where}
				group by ${g.group}
			) as groups) as groups,
			count(distinct o.order_id)::int as orders,
			coalesce(sum(i.quantity), 0)::int as units,
			coalesce(sum(i.quantity * i.unit_price), 0)::numeric(12, 2)::text as revenue
		from orders o
		join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
		where ${where}`,
		params,
	);
	const t = totals.rows[0]!;
	return { rows: rows.rows, groups: t.groups, orders: t.orders, units: t.units, revenue: t.revenue };
}
