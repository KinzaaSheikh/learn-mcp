import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant/context";
import { forTenant } from "../db/tenant";
import { createOrder, OrderRejected } from "../sales/create-order";
import { storeError, toolError } from "./errors";

/** Today in UTC, YYYY-MM-DD. */
const todayUtc = (): string => new Date().toISOString().slice(0, 10);

// One message for every way a quantity can be wrong, so the model knows what a good one is.
const QUANTITY = { error: "quantity must be a whole number from 1 to 10,000." };

const item = z.object({
	product: z.string().trim().min(1, { error: "product can't be empty." }).max(100, { error: "product names are at most 100 characters." }).describe("The product's exact name, as get_sales_summary (group_by product) shows it, for example \"Sunflower Oil 3L\". Case doesn't matter."),
	quantity: z.number(QUANTITY).int(QUANTITY).min(1, QUANTITY).max(10_000, QUANTITY).describe("How many units, a whole number from 1 to 10,000."),
});

const inputSchema = z.strictObject({
	customer_id: z
		.number()
		.int()
		.positive()
		.describe("The customer's ID. Find it with list_orders, filtering by part of the customer's name: every order shows its customer_id."),
	order_date: z
		.iso.date({ error: "order_date must be a real date written YYYY-MM-DD, for example 2026-12-14." })
		.optional()
		.describe("The order's date, YYYY-MM-DD, not in the future. Leave it out for today."),
	items: z
		.array(item)
		.min(1, { error: "An order needs at least one item." })
		.max(50, { error: "An order can have at most 50 lines; split a bigger one into several orders." })
		.refine((items) => new Set(items.map((i) => i.product.trim().toLowerCase())).size === items.length, {
			message: "Each product may appear only once in an order: add the quantities together instead.",
		})
		.describe("The products and quantities, 1 to 50 lines, each product once. Prices are not given: each line is charged the product's current list price."),
});

const outputSchema = z.object({
	order: z.object({
		order_id: z.number().int(),
		order_no: z.string().describe("The new order's number, as it will appear on the invoice."),
		order_date: z.string(),
		customer_id: z.number().int(),
		customer: z.string(),
		items: z.array(
			z.object({
				product_id: z.number().int(),
				product: z.string(),
				quantity: z.number().int(),
				unit_price: z.string().describe("PKR: the product's list price when the order was created, kept even if the price changes later."),
				line_total: z.string().describe("PKR."),
			}),
		),
		total: z.string().describe("PKR."),
	}),
});

/**
 * Records a new sales order for the caller's company. The model supplies only who and what;
 * the server supplies the company (token), the order number (the company's counter) and the
 * prices (the catalog), so none of those can be made up or tampered with.
 */
export function registerCreateOrder(server: McpServer): void {
	server.registerTool(
		"create_order",
		{
			title: "Create an order",
			description:
				"Record a new sales order for the user's company: one existing customer, and one or more existing products with quantities. Each line is charged the product's current list price, and the server assigns the next order number. Only call this when the user has clearly asked to record an order and has confirmed the customer, products and quantities; it writes to the sales database, and calling it twice creates two orders. If it reports an unknown customer or product, correct it (it suggests similar names) and call again.",
			inputSchema,
			outputSchema,
			// A write, so not read-only. Not destructive: it only adds rows and never changes or removes
			// existing ones. Not idempotent: the same call twice makes two orders. Closed world: it
			// touches only this server's own database.
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		},
		async ({ customer_id, order_date, items }) => {
			const orderDate = order_date ?? todayUtc();
			if (orderDate > todayUtc()) {
				return toolError(`The order date ${orderDate} is in the future. Use today's date (${todayUtc()}) or an earlier one, or leave order_date out. Nothing was saved.`);
			}
			if (orderDate < "2000-01-01") {
				return toolError(`The order date ${orderDate} is before 2000, which is almost certainly a typo. Check the date and try again. Nothing was saved.`);
			}

			const tenant = getTenant();
			const { orgId, userId } = tenant;
			let order;
			try {
				order = await forTenant(tenant, (client) =>
					createOrder(client, orgId, userId, { customerId: customer_id, orderDate, items: items.map((i) => ({ product: i.product.trim(), quantity: i.quantity })) }),
				);
			} catch (error) {
				if (error instanceof OrderRejected) return toolError(error.message);
				// The transaction was rolled back, so nothing was saved and it is safe to try again.
				return storeError("create_order", error, "Nothing was saved, so it is safe to try the same order again in a moment.");
			}

			const lines = order.items.map((l) => `${l.quantity} x ${l.product} @ PKR ${l.unit_price} = PKR ${l.line_total}`);
			const text = `Created order ${order.order_no} for ${order.customer} on ${order.order_date}:\n${lines.join("\n")}\nTotal: PKR ${order.total}.`;
			return {
				content: [{ type: "text", text }],
				structuredContent: { order },
			};
		},
	);
}
