import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { getIdentity } from "../auth/identity";
import { withClient } from "../db/client";
import { QUESTIONS } from "../sales/questions";
import { storeError } from "./errors";

const COMPARISON_IDS = ["revenue_by_city", "revenue_by_category", "customer_count"] as const;
type ComparisonId = (typeof COMPARISON_IDS)[number];

type Row = { key: string; value: string };

/**
 * Each comparison is two fixed queries: one over the flat spreadsheet, one over the
 * normalized tables. Both return rows of { key, value }, so they can be lined up.
 * Both filter on org_id = $1, the caller's company.
 */
const COMPARISONS: Record<ComparisonId, { title: string; flat: string; normalized: string }> = {
	revenue_by_city: {
		title: "Revenue by customer city",
		// The flat table can only add up rows that hold one price and one quantity; rows with
		// a list in the cell ("1450.00, 2100.00") can't be turned into numbers, so they drop out.
		flat: `
			select customer_city as key, sum(unit_price::numeric * quantity::int)::numeric(12, 2)::text as value
			from staging.flat_sales
			where org_id = $1 and unit_price !~ ','
			group by customer_city
			order by 1`,
		normalized: `select city as key, revenue as value from (${QUESTIONS.revenue_by_city.sql}) as q order by 1`,
	},
	revenue_by_category: {
		title: "Revenue by product category",
		flat: `
			select product_category as key, sum(unit_price::numeric * quantity::int)::numeric(12, 2)::text as value
			from staging.flat_sales
			where org_id = $1 and unit_price !~ ','
			group by product_category
			order by 1`,
		normalized: `select category as key, revenue as value from (${QUESTIONS.revenue_by_category.sql}) as q order by 1`,
	},
	customer_count: {
		title: "How many customers the company has",
		flat: `
			select 'customers by name' as key, count(distinct customer_name)::text as value from staging.flat_sales where org_id = $1
			union all
			select 'customers by name and city', count(distinct (customer_name, customer_city))::text from staging.flat_sales where org_id = $1
			union all
			select 'customers by email', count(distinct lower(customer_email))::text from staging.flat_sales where org_id = $1`,
		normalized: `
			select 'customers by name' as key, count(distinct name)::text as value from customers where org_id = $1
			union all
			select 'customers by name and city', count(distinct (name, city))::text from customers where org_id = $1
			union all
			select 'customers by email', count(*)::text from customers where org_id = $1`,
	},
};

/** The anomalies in the caller's flat spreadsheet that explain why the two designs disagree. */
const ANOMALIES_SQL = `
	select
		(select count(*)::int from staging.flat_sales where org_id = $1 and product_name like '%,%') as list_rows,
		coalesce((
			select json_agg(json_build_object('customer', customer_name, 'cities', cities) order by customer_name)
			from (
				select customer_name, array_agg(distinct customer_city order by customer_city) as cities
				from staging.flat_sales where org_id = $1
				group by customer_name having count(distinct customer_city) > 1
			) as m
		), '[]'::json) as split_customers`;

const rowSchema = z.object({ key: z.string(), value: z.string() });
const outputSchema = z.object({
	question: z.enum(COMPARISON_IDS),
	title: z.string(),
	flat: z.array(rowSchema).describe("The answer from staging.flat_sales, the original spreadsheet."),
	normalized: z.array(rowSchema).describe("The answer from the normalized tables."),
	differences: z
		.array(z.object({ key: z.string(), flat: z.string().nullable(), normalized: z.string().nullable() }))
		.describe("Every key where the two answers disagree; null means the key is missing from that design."),
	anomalies: z.array(z.string()).describe("What in the flat spreadsheet causes the differences."),
});

/** Lines up two answers by key and keeps only the keys where they disagree. */
function diff(flat: Row[], normalized: Row[]) {
	const keys = [...new Set([...flat, ...normalized].map((r) => r.key))].sort();
	return keys
		.map((key) => ({
			key,
			flat: flat.find((r) => r.key === key)?.value ?? null,
			normalized: normalized.find((r) => r.key === key)?.value ?? null,
		}))
		.filter((d) => d.flat !== d.normalized);
}

/** Runs one question against both designs and explains why the answers differ. */
export function registerCompareDesigns(server: McpServer): void {
	server.registerTool(
		"compare_designs",
		{
			title: "Compare the spreadsheet with the normalized design",
			description:
				"Run the same question against the original flat sales spreadsheet and against the normalized tables, and report where the answers differ and which spreadsheet problems cause it (several products in one cell, a customer stored with two different cities). Questions: revenue_by_city, revenue_by_category, customer_count. Use this when the user asks why the data was normalized, why the old spreadsheet gave wrong or inconsistent numbers, or why a customer appeared with two cities. For normal sales questions, use answer_business_question.",
			inputSchema: z.object({
				question: z.enum(COMPARISON_IDS).describe("Which question to run against both designs."),
			}),
			outputSchema,
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async ({ question }) => {
			const { orgId } = getIdentity();
			const { title, flat: flatSql, normalized: normalizedSql } = COMPARISONS[question];
			try {
				const result = await withClient(env.DATABASE_URL, async (client) => {
					const flat = (await client.query<Row>(flatSql, [orgId])).rows;
					const normalized = (await client.query<Row>(normalizedSql, [orgId])).rows;
					const found = (await client.query<{ list_rows: number; split_customers: { customer: string; cities: string[] }[] }>(ANOMALIES_SQL, [orgId]))
						.rows[0]!;
					return { flat, normalized, found };
				});

				const anomalies: string[] = [];
				if (result.found.list_rows > 0) {
					anomalies.push(
						`${result.found.list_rows} spreadsheet rows list several products in one cell (a first normal form problem), so their prices and quantities can't be added up and are missing from the flat totals.`,
					);
				}
				for (const { customer, cities } of result.found.split_customers) {
					anomalies.push(
						`${customer} appears with ${cities.length} different cities (${cities.join(", ")}) because only some rows were updated when it moved (an update anomaly). The normalized design stores the city once, on the customer.`,
					);
				}
				const differences = diff(result.flat, result.normalized);
				const text =
					`${title}: ${differences.length === 0 ? "both designs agree." : `${differences.length} differences between the spreadsheet and the normalized tables:`}\n` +
					differences.map((d) => `- ${d.key}: spreadsheet ${d.flat ?? "(missing)"}, normalized ${d.normalized ?? "(missing)"}`).join("\n") +
					(anomalies.length ? `\nWhy:\n${anomalies.map((a) => `- ${a}`).join("\n")}` : "");
				return {
					content: [{ type: "text", text }],
					structuredContent: { question, title, flat: result.flat, normalized: result.normalized, differences, anomalies },
				};
			} catch (error) {
				return storeError("compare_designs", error, "Nothing was changed. Try again in a moment.");
			}
		},
	);
}
