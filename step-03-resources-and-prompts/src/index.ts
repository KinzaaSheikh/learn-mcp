import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler itself holds no request
// data: it calls createServer() to build a fresh McpServer for every request.
//
// When a note is created or deleted, the tools call onNotesChanged, which publishes
// notifications/resources/list_changed to every client that holds a subscriptions/listen
// stream open on THIS handler (in this copy of the Worker). See NOTES.md for why that's fine here.
const mcpHandler = createMcpHandler(
  () => createServer({ onNotesChanged: () => mcpHandler.notify.resourcesChanged() }),
  { route: "/mcp" },
);

export default {
  fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
