import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { getIdentity } from "../auth/identity";
import { withClient } from "../db/client";
import { QUESTION_IDS, QUESTIONS } from "../sales/questions";
import { storeError } from "./errors";

const inputSchema = z.object({
	question: z
		.enum(QUESTION_IDS)
		.describe(
			"Which question to answer: " +
				QUESTION_IDS.map((id) => `${id} (${QUESTIONS[id].title})`).join("; ") +
				".",
		),
	limit: z
		.number()
		.int()
		.min(1)
		.max(20)
		.default(5)
		.describe("For the ranked lists (top_products, best_customers, repeat_customers): how many rows to return, 1 to 20. Ignored by the others."),
});

const cell = z.union([z.string(), z.number(), z.null()]);
const outputSchema = z.object({
	question: z.enum(QUESTION_IDS).describe("The question that was answered."),
	title: z.string().describe("What the answer shows."),
	rows: z.array(z.record(z.string(), cell)).describe("The answer, one object per row. Money is in PKR, as text with two decimals."),
	rowCount: z.number().int().describe("How many rows were returned."),
});

/** Formats rows as a small text table for clients that only show text. */
function asText(title: string, rows: Record<string, unknown>[]): string {
	if (rows.length === 0) return `${title}: no rows.`;
	const columns = Object.keys(rows[0]!);
	const lines = rows.map((row) => columns.map((c) => String(row[c])).join(" | "));
	return `${title} (amounts in PKR):\n${columns.join(" | ")}\n${lines.join("\n")}`;
}

/**
 * Answers one of ten named business questions about the caller's company. The model
 * chooses the question; the SQL is fixed in src/sales/questions.ts and the company comes
 * from the verified token, so there is no way to ask about another company or to run
 * any other SQL.
 */
export function registerAnswerBusinessQuestion(server: McpServer): void {
	server.registerTool(
		"answer_business_question",
		{
			title: "Answer a sales question",
			description:
				"Answer a common question about the user's company's sales, from the sales database: revenue by month, category or city, orders per month, best-selling products, best and repeat customers, average order value, products sold at more than one price, and products never sold. Use this whenever the user asks about their sales, revenue, customers or products. Pick the closest of the ten questions; if none fits, say so instead of guessing. Amounts are in PKR and use the price each item was actually sold at.",
			inputSchema,
			outputSchema,
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async ({ question, limit }) => {
			const { orgId } = getIdentity();
			const { title, ranked, sql } = QUESTIONS[question];
			let rows: Record<string, string | number | null>[];
			try {
				rows = await withClient(env.DATABASE_URL, async (client) => {
					const result = await client.query<Record<string, string | number | null>>(sql, ranked ? [orgId, limit] : [orgId]);
					return result.rows;
				});
			} catch (error) {
				return storeError("answer_business_question", error, "Nothing was changed. Try the same question again in a moment.");
			}

			let text = asText(title, rows);
			if (rows.length === 0 && question !== "products_never_sold" && question !== "price_changes") {
				text += " Your company has no sales recorded yet. If this is a new account, the demo data can be loaded into it (npm run seed -- <orgId>, where orgId comes from who_am_i).";
			}
			return {
				content: [{ type: "text", text }],
				structuredContent: { question, title, rows, rowCount: rows.length },
			};
		},
	);
}
