import { McpServer } from "@modelcontextprotocol/server";
import { registerGetTime } from "./tools/get-time";
import { registerGreet } from "./tools/greet";

/**
 * Builds a brand-new MCP server for one request.
 *
 * createMcpHandler calls this factory on every request, so each request gets
 * its own McpServer and its own tool registrations. Nothing here may be cached
 * in module scope: any copy of the Worker must be able to answer any request.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "0.1.0" });

  registerGreet(server);
  registerGetTime(server);

  return server;
}
