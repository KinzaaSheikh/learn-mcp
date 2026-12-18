import { exports } from "cloudflare:workers";
import { BASE } from "./oauth";

const PROTOCOL_VERSION = "2026-07-28";
let nextId = 5000;

export type RpcReply = {
	result?: {
		isError?: boolean;
		content?: { type: string; text: string }[];
		structuredContent?: Record<string, any>;
		contents?: { uri: string; text: string }[];
		[key: string]: unknown;
	};
	error?: { code: number; message: string };
};

/** Sends one modern (2026-07-28) MCP request to /mcp as the user who owns `accessToken`. */
export async function rpc(accessToken: string, method: string, params: Record<string, unknown> = {}, name?: string): Promise<RpcReply> {
	const headers: Record<string, string> = {
		host: "localhost",
		authorization: `Bearer ${accessToken}`,
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		"mcp-protocol-version": PROTOCOL_VERSION,
		"mcp-method": method,
	};
	if (name) headers["mcp-name"] = name;
	const response = await exports.default!.fetch(`${BASE}/mcp`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: nextId++,
			method,
			params: {
				...params,
				_meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": {} },
			},
		}),
	});
	const text = await response.text();
	const json = text.trimStart().startsWith("{") ? text : (text.split("\n").find((line) => line.startsWith("data: ")) ?? "").slice(6);
	return JSON.parse(json) as RpcReply;
}

/** Calls a tool as the user who owns `accessToken`. */
export function callTool(accessToken: string, name: string, args: Record<string, unknown> = {}): Promise<RpcReply> {
	return rpc(accessToken, "tools/call", { name, arguments: args }, name);
}
