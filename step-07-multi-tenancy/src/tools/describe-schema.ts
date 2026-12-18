import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant/context";
import { forTenant } from "../db/tenant";
import { storeError } from "./errors";

/**
 * The tables the model may learn about, with a plain description of each. A fixed list,
 * so the tool never reveals other tables (schema_migrations, the 1NF and 2NF teaching
 * tables) and the row-count query below only ever names a table from this list.
 */
const TABLES = [
	{ schema: "public", name: "customers", about: "One row per customer: name, email and city. Orders point here." },
	{ schema: "public", name: "categories", about: "Product categories, each name stored once." },
	{ schema: "public", name: "products", about: "The catalog: each product's name, category and today's list price." },
	{ schema: "public", name: "orders", about: "One row per order: its number, date and customer." },
	{
		schema: "public",
		name: "order_items",
		about: "The lines of each order: product, quantity and the unit price it was sold at (a copy kept on purpose, so old orders keep their price).",
	},
	{
		schema: "staging",
		name: "flat_sales",
		about:
			"The original spreadsheet, kept for comparison: one row per order line, repeating customer and product details. Not normalized; it has update, insert and delete anomalies. A few rows list several products in one cell (breaking first normal form), so it has FEWER rows than order_items has lines: splitting those cells created the extra lines, nothing was duplicated. In the demo data, 4 rows hold 9 products, so 485 rows became 490 order lines.",
	},
] as const;

/** Row counts for the caller's company, one per table. Exported for test/query-scope.test.ts. */
export const COUNT_ROWS_SQL = TABLES.map((t) => `select '${t.name}' as table_name, count(*)::int as n from ${t.schema}.${t.name} where org_id = $1`).join(" union all ");

const columnSchema = z.object({
	name: z.string(),
	type: z.string().describe("The Postgres type, such as bigint, text, numeric or date."),
	nullable: z.boolean().describe("Whether the column may be empty (NULL)."),
});
const tableSchema = z.object({
	table: z.string().describe("schema.table"),
	about: z.string().describe("What one row of the table means."),
	rowsInYourCompany: z.number().int().describe("How many rows of this table belong to the user's company."),
	columns: z.array(columnSchema),
	primaryKey: z.array(z.string()).describe("The columns that identify one row. org_id comes first: the company is in every key."),
	foreignKeys: z.array(z.string()).describe("Pointers to other tables, as Postgres defines them."),
	unique: z.array(z.string()).describe("Other column sets that must be unique within the company."),
	checks: z.array(z.string()).describe("Rules each row must satisfy, such as quantity > 0."),
});
const outputSchema = z.object({ tables: z.array(tableSchema) });

type ColumnRow = { table_schema: string; table_name: string; column_name: string; data_type: string; is_nullable: string };
type ConstraintRow = { table_schema: string; table_name: string; contype: string; definition: string; columns: string[] };

/** Explains the sales database's design: tables, columns, keys and constraints. */
export function registerDescribeSchema(server: McpServer): void {
	server.registerTool(
		"describe_schema",
		{
			title: "Describe the sales database",
			description:
				"Describe how the sales database is designed: each table, what one row means, its columns and types, its primary key, foreign keys, unique rules and checks, and how many rows belong to the user's company. Use this when the user asks how the data is organised, what tables or columns exist, how tables relate, or why the design is normalized. To answer questions about the sales themselves, use answer_business_question instead.",
			inputSchema: z.strictObject({}),
			outputSchema,
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async () => {
			const tenant = getTenant();
			const { orgId } = tenant;
			const schemas = TABLES.map((t) => t.schema);
			const names = TABLES.map((t) => t.name);
			try {
				const tables = await forTenant(tenant, async (client) => {
					// Columns and constraints come from Postgres's own catalog, so this always
					// describes the database as it really is, not as someone wrote it down.
					const columns = await client.query<ColumnRow>(
						`select c.table_schema, c.table_name, c.column_name, c.data_type, c.is_nullable
						from information_schema.columns c
						join unnest($1::text[], $2::text[]) as t (s, n) on t.s = c.table_schema and t.n = c.table_name
						order by c.table_schema, c.table_name, c.ordinal_position`,
						[schemas, names],
					);
					const constraints = await client.query<ConstraintRow>(
						`select n.nspname as table_schema, r.relname as table_name, k.contype::text as contype,
							pg_get_constraintdef(k.oid) as definition,
							array(select a.attname::text from unnest(k.conkey) with ordinality as u (attnum, pos)
								join pg_attribute a on a.attrelid = k.conrelid and a.attnum = u.attnum order by u.pos) as columns
						from pg_constraint k
						join pg_class r on r.oid = k.conrelid
						join pg_namespace n on n.oid = r.relnamespace
						join unnest($1::text[], $2::text[]) as t (s, n) on t.s = n.nspname and t.n = r.relname
						where k.contype in ('p', 'f', 'u', 'c')
						order by k.conname`,
						[schemas, names],
					);
					// Row counts for the caller's company only. The table name comes from the
					// fixed TABLES list above, never from input, so building the SQL is safe.
					const counts = await client.query<{ table_name: string; n: number }>(
						COUNT_ROWS_SQL,
						[orgId],
					);

					return TABLES.map((t) => {
						const own = (row: { table_schema: string; table_name: string }) => row.table_schema === t.schema && row.table_name === t.name;
						const mine = constraints.rows.filter(own);
						const defs = (type: string) => mine.filter((k) => k.contype === type).map((k) => k.definition);
						return {
							table: `${t.schema}.${t.name}`,
							about: t.about,
							rowsInYourCompany: counts.rows.find((c) => c.table_name === t.name)?.n ?? 0,
							columns: columns.rows.filter(own).map((c) => ({ name: c.column_name, type: c.data_type, nullable: c.is_nullable === "YES" })),
							primaryKey: mine.find((k) => k.contype === "p")?.columns ?? [],
							foreignKeys: defs("f"),
							unique: defs("u"),
							checks: defs("c"),
						};
					});
				});

				const text = tables
					.map(
						(t) =>
							`${t.table} (${t.rowsInYourCompany} rows in your company): ${t.about}\n` +
							`  columns: ${t.columns.map((c) => `${c.name} ${c.type}`).join(", ")}\n` +
							`  primary key: (${t.primaryKey.join(", ")})` +
							(t.foreignKeys.length ? `\n  foreign keys: ${t.foreignKeys.join("; ")}` : ""),
					)
					.join("\n");
				return { content: [{ type: "text", text }], structuredContent: { tables } };
			} catch (error) {
				return storeError("describe_schema", error, "Nothing was changed. Try again in a moment.");
			}
		},
	);
}
