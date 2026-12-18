import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant/context";
import { forTenant } from "../db/tenant";
import { decodeCursor, encodeCursor, listOrders, type OrderFilters } from "../sales/orders";
import { storeError, toolError } from "./errors";

const day = z.iso.date();

const inputSchema = z.strictObject({
	from: day.optional().describe("Only orders on or after this date, YYYY-MM-DD."),
	to: day.optional().describe("Only orders on or before this date, YYYY-MM-DD."),
	customer: z.string().trim().min(1).max(100).optional().describe("Only orders from customers whose name contains this text, any case (for example \"karachi\" or \"Mart\")."),
	product: z.string().trim().min(1).max(100).optional().describe("Only orders that include a product whose name contains this text, any case (for example \"oil\")."),
	limit: z.number().int().min(1).max(50).default(20).describe("Orders per page, 1 to 50. Keep the default unless the user asks for more."),
	cursor: z
		.string()
		.max(1000)
		.optional()
		.describe("To get the next page, pass next_cursor from the previous reply, with the same filters. Leave it out for the first page."),
});

const order = z.object({
	order_id: z.number().int(),
	order_no: z.string().describe("The order number people see on invoices."),
	order_date: z.string().describe("YYYY-MM-DD."),
	customer_id: z.number().int(),
	customer: z.string(),
	items: z.number().int().describe("How many different products the order has."),
	total: z.string().describe("Order total in PKR, as text with two decimals, at the prices the items were sold at."),
});

const outputSchema = z.object({
	orders: z.array(order).describe("This page, newest first."),
	matching: z.number().int().describe("How many orders match the filters in all, across every page."),
	next_cursor: z.string().nullable().describe("Pass this as cursor to get the next page; null when this is the last page."),
});

/**
 * Lists the caller's company's orders a page at a time, newest first. A page, not the whole
 * table: a list that fills the model's context is a list the model can't reason about.
 */
export function registerListOrders(server: McpServer): void {
	server.registerTool(
		"list_orders",
		{
			title: "List orders",
			description:
				"List the user's company's sales orders, newest first, one page at a time, with each order's number, date, customer, number of items and total in PKR. Filter by a date range, part of a customer's name or part of a product's name. Use this to find or browse specific orders. For totals or trends, use get_sales_summary instead of paging through every order. If next_cursor is not null and the user wants more, call again with the same filters and that cursor.",
			inputSchema,
			outputSchema,
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async ({ from, to, customer, product, limit, cursor }) => {
			if (from && to && from > to) {
				return toolError(`The date range is backwards: from (${from}) is after to (${to}). Swap them and try again.`);
			}
			// Only the filters that were given, so the cursor compares like with like.
			const filters: OrderFilters = {
				...(from ? { from } : {}),
				...(to ? { to } : {}),
				...(customer ? { customer } : {}),
				...(product ? { product } : {}),
			};
			const tenant = getTenant();
			let after: { date: string; id: number } | null = null;
			if (cursor) {
				const decoded = await decodeCursor(tenant, cursor, filters);
				if ("error" in decoded) return toolError(decoded.error);
				after = decoded;
			}

			let page;
			try {
				page = await forTenant(tenant, (client) => listOrders(client, tenant.orgId, filters, limit, after));
			} catch (error) {
				return storeError("list_orders", error, "Nothing was changed. Try again in a moment.");
			}

			const { orders, matching, next } = page;
			// Sealed for this company and user, so it is refused if anyone else sends it back.
			const nextCursor = next ? await encodeCursor(tenant, next, filters) : null;
			let text: string;
			if (orders.length === 0) {
				text = matching === 0 ? "No orders match these filters." : "There are no more orders after this point.";
			} else {
				// The text repeats everything the model needs to act on, customer_id (for create_order)
				// and next_cursor (for the next page) included: some clients, Claude among them, show
				// the model only the text and not structuredContent.
				const lines = orders.map(
					(o) => `${o.order_no} | ${o.order_date} | ${o.customer} (customer_id ${o.customer_id}) | ${o.items} items | PKR ${o.total}`,
				);
				text = `${orders.length} of ${matching} matching orders, newest first:\n${lines.join("\n")}`;
				text += nextCursor
					? `\nMore orders match. For the next page, call list_orders again with the same filters and cursor: ${nextCursor}`
					: "\nThat is the last page.";
			}
			return {
				content: [{ type: "text", text }],
				structuredContent: { orders, matching, next_cursor: nextCursor },
			};
		},
	);
}
