import { McpServer } from "@modelcontextprotocol/server";

/**
 * Builds a brand-new MCP server for one request.
 *
 * createMcpHandler calls this factory on every request, so each request gets
 * its own McpServer and its own tool registrations. Nothing here may be cached
 * in module scope: any copy of the Worker must be able to answer any request.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });

  // Tools are registered here in the next prompt (greet and get_time).

  return server;
}
