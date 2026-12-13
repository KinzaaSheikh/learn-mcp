import type { CallToolResult } from "@modelcontextprotocol/server";

/**
 * A tool error the model can act on: isError tells the host the call failed, and the
 * text says what went wrong and what to do next. Returning this, instead of throwing,
 * keeps the message in our words rather than a raw runtime error.
 */
export function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/**
 * For failures we didn't expect, such as Workers KV not answering. The real error goes to
 * the Worker's logs (observability is on in cloudflare.config.ts), never to the model, because it
 * can hold internal details. The model gets a plain message with a safe next step.
 */
export function storeError(tool: string, error: unknown, nextStep: string): CallToolResult {
  console.error(`${tool}: notes store error`, error);
  return toolError(`The notes store didn't respond, so ${tool} couldn't finish. ${nextStep}`);
}
