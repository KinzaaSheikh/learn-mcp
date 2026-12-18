import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant/context";
import { forTenant } from "../db/tenant";
import { GROUP_BY, salesSummary } from "../sales/orders";
import { storeError, toolError } from "./errors";

const day = z.iso.date();

const inputSchema = z.strictObject({
	group_by: z
		.enum(GROUP_BY)
		.describe("month: revenue for each month, oldest first. product: the top products by revenue. customer: the top customers by revenue."),
	from: day.optional().describe("Only orders on or after this date, YYYY-MM-DD."),
	to: day.optional().describe("Only orders on or before this date, YYYY-MM-DD."),
	limit: z
		.number()
		.int()
		.min(1)
		.max(25)
		.default(10)
		.describe("For product and customer: how many of the top rows to return, 1 to 25. Months are always returned in full."),
});

const outputSchema = z.object({
	group_by: z.enum(GROUP_BY),
	rows: z
		.array(
			z.object({
				key: z.string().describe("The month (YYYY-MM), product name or customer name."),
				detail: z.string().nullable().describe("The product's category or the customer's city; null for months."),
				orders: z.number().int(),
				units: z.number().int(),
				revenue: z.string().describe("PKR, as text with two decimals."),
			}),
		)
		.describe("One row per group."),
	groups: z.number().int().describe("How many groups there are in all; more than rows.length when only the top rows are shown."),
	totals: z
		.object({ orders: z.number().int(), units: z.number().int(), revenue: z.string() })
		.describe("Totals for the whole date range, for working out shares."),
});

/**
 * Totals by month, product or customer: one small answer the model can reason about,
 * instead of the hundreds of orders it would otherwise have to page through and add up.
 */
export function registerGetSalesSummary(server: McpServer): void {
	server.registerTool(
		"get_sales_summary",
		{
			title: "Summarize sales",
			description:
				"Summarize the user's company's sales for a date range (or all time): revenue, orders and units for each month, or for the top products or top customers, plus totals for the whole range. Use this for totals, trends and rankings, such as \"how did March compare with April\" or \"who were our best customers this quarter\". Amounts are in PKR, at the prices items were sold at. To see individual orders, use list_orders.",
			inputSchema,
			outputSchema,
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async ({ group_by, from, to, limit }) => {
			if (from && to && from > to) {
				return toolError(`The date range is backwards: from (${from}) is after to (${to}). Swap them and try again.`);
			}
			const tenant = getTenant();
			const { orgId } = tenant;
			let summary;
			try {
				summary = await forTenant(tenant, (client) =>
					salesSummary(client, orgId, group_by, { ...(from ? { from } : {}), ...(to ? { to } : {}) }, limit),
				);
			} catch (error) {
				return storeError("get_sales_summary", error, "Nothing was changed. Try again in a moment.");
			}

			const range = from || to ? ` from ${from ?? "the first order"} to ${to ?? "today"}` : "";
			let text: string;
			if (summary.orders === 0) {
				text = `No sales${range}.`;
			} else {
				const heading =
					group_by === "month"
						? `Sales by month${range}`
						: `Top ${summary.rows.length} of ${summary.groups} ${group_by === "product" ? "products" : "customers"} by revenue${range}`;
				const lines = summary.rows.map((r) => `${r.key}${r.detail ? ` (${r.detail})` : ""} | ${r.orders} orders | ${r.units} units | PKR ${r.revenue}`);
				text = `${heading}:\n${lines.join("\n")}\nTotal${range}: ${summary.orders} orders, ${summary.units} units, PKR ${summary.revenue}.`;
			}
			return {
				content: [{ type: "text", text }],
				structuredContent: {
					group_by,
					rows: summary.rows,
					groups: summary.groups,
					totals: { orders: summary.orders, units: summary.units, revenue: summary.revenue },
				},
			};
		},
	);
}
