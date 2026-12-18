import { McpServer } from "@modelcontextprotocol/server";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompanyTools } from "./tools/company";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";
import { registerWhoAmI } from "./tools/who-am-i";

/**
 * Builds a brand-new MCP server for one request.
 *
 * createMcpHandler calls this factory on every request, so each request gets
 * its own McpServer and its own registrations. Nothing here may be cached
 * in module scope: any copy of the Worker must be able to answer any request,
 * which is why business data lives in Neon Postgres (see src/db/client.ts)
 * and sign-in data in D1.
 *
 * Step 5 replaces the step 2 to 4 notes (Workers KV) with sales data in Neon.
 * The sales tools are read-only and scoped to the caller's company; none accepts SQL:
 * - describe_schema: the tables, columns and keys
 * - answer_business_question: one of ten fixed, parameterized questions (src/sales/questions.ts)
 * - compare_designs: one question against the flat spreadsheet and the normalized tables
 *
 * Step 6 adds production data tools, reached through Hyperdrive as the least-privilege role:
 * - list_orders: filters and cursor pagination, newest first
 * - get_sales_summary: totals by month, product or customer for a date range
 * - create_order: the first write: validated, one transaction, prices copied from the catalog
 *
 * Step 7 adds the company tools (src/tools/company.ts): list_my_companies, get_company_settings,
 * and the admin-only update_company_settings, invite_member and remove_member.
 *
 * And from step 4:
 * - who_am_i: the tenant context every handler reads with getTenant() (src/tenant/context.ts)
 * - list_company_members: admin-only, from the auth database
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-07", version: "0.1.0" });

  registerDescribeSchema(server);
  registerAnswerBusinessQuestion(server);
  registerCompareDesigns(server);
  registerListOrders(server);
  registerGetSalesSummary(server);
  registerCreateOrder(server);
  registerWhoAmI(server);
  registerListCompanyMembers(server);
  registerCompanyTools(server);

  return server;
}
