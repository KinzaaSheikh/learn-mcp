import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { authorize, BASE, connectNewUser, signUp } from "./helpers/oauth";

const PROTOCOL_VERSION = "2026-07-28";
const worker = exports.default!;

/** Calls who_am_i over /mcp with the given Authorization header (or none). */
async function whoAmI(authorization?: string): Promise<Response> {
	const headers: Record<string, string> = {
		host: "localhost",
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		"mcp-protocol-version": PROTOCOL_VERSION,
		"mcp-method": "tools/call",
		"mcp-name": "who_am_i",
	};
	if (authorization) headers.authorization = authorization;
	return worker.fetch(`${BASE}/mcp`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "who_am_i",
				arguments: {},
				_meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": {} },
			},
		}),
	});
}

/** Reads a JSON-RPC reply that may come back as plain JSON or as one SSE event. */
async function readReply(response: Response): Promise<{ result?: { structuredContent?: Record<string, unknown> }; error?: { message: string } }> {
	const text = await response.text();
	const json = text.trimStart().startsWith("{") ? text : (text.split("\n").find((line) => line.startsWith("data: ")) ?? "").slice(6);
	return JSON.parse(json);
}

describe("/mcp without a valid token", () => {
	it("answers 401 with the discovery info clients use to start sign-in", async () => {
		const response = await whoAmI();
		expect(response.status).toBe(401);
		expect(response.headers.get("www-authenticate")).toContain(
			`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
		);
	});

	it("rejects a made-up token with 401", async () => {
		const response = await whoAmI("Bearer not-a-real-token");
		expect(response.status).toBe(401);
	});
});

describe("identity inside tools", () => {
	it("gives tools the user and the company from the token, and the role from the database", async () => {
		const connection = await connectNewUser("Grace");
		const response = await whoAmI(`Bearer ${connection.accessToken}`);
		expect(response.status).toBe(200);
		const reply = await readReply(response);
		expect(reply.result?.structuredContent).toEqual({ userId: connection.userId, orgId: connection.orgId, role: "admin" });
	});

	it("re-reads the role on every request, so a demotion applies to the next call with the same token", async () => {
		const connection = await connectNewUser("Hopper");
		await env.AUTH_DB.prepare(`update member set role = 'member' where userId = ? and organizationId = ?`)
			.bind(connection.userId, connection.orgId)
			.run();

		const reply = await readReply(await whoAmI(`Bearer ${connection.accessToken}`));
		expect(reply.result?.structuredContent?.role).toBe("member");
	});

	it("refuses a removed member with 403, even though their token is still valid", async () => {
		const connection = await connectNewUser("Lovelace");
		await env.AUTH_DB.prepare(`delete from member where userId = ? and organizationId = ?`)
			.bind(connection.userId, connection.orgId)
			.run();

		const response = await whoAmI(`Bearer ${connection.accessToken}`);
		expect(response.status).toBe(403);
		expect((await readReply(response)).error?.message).toContain("no longer a member");
	});

	it("puts the user's own company in the token", async () => {
		const cookie = await signUp(`turing-${crypto.randomUUID()}@example.com`, "Turing");
		const { claims } = await authorize(cookie);
		const membership = await env.AUTH_DB.prepare(`select organizationId from member where userId = ?`)
			.bind(claims.sub)
			.first<{ organizationId: string }>();
		expect(claims.org_id).toBe(membership?.organizationId);
		expect(claims.aud).toContain(`${BASE}/mcp`);
	});
});

/** Starts an OAuth flow with no session and returns the signed query Better Auth gives /sign-in. */
async function startFlowWithoutSession(): Promise<URL> {
	const registration = await worker.fetch(`${BASE}/api/auth/oauth2/register`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ client_name: "Test", redirect_uris: ["https://client.example/callback"], token_endpoint_auth_method: "none" }),
	});
	const { client_id } = (await registration.json()) as { client_id: string };
	const query = new URLSearchParams({
		response_type: "code",
		client_id,
		redirect_uri: "https://client.example/callback",
		scope: "openid",
		code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
		code_challenge_method: "S256",
		resource: `${BASE}/mcp`,
	});
	const start = await worker.fetch(`${BASE}/api/auth/oauth2/authorize?${query}`, { redirect: "manual" });
	return new URL(start.headers.get("location") ?? "", BASE);
}

describe("sign-in pages", () => {
	it.each(["/sign-in", "/consent", "/select-company", "/accept-invitation", "/sign-out"])("serves %s with a strict Content-Security-Policy and no framing", async (path) => {
		const response = await worker.fetch(`${BASE}${path}`);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
		expect(response.headers.get("x-frame-options")).toBe("DENY");
	});

	it("continues to consent after signing in on /sign-in with the signed OAuth query", async () => {
		const email = `sign-in-${crypto.randomUUID()}@example.com`;
		await signUp(email);
		// Start a flow with no session: Better Auth sends the browser to /sign-in with a signed query.
		const signInUrl = await startFlowWithoutSession();
		expect(signInUrl.pathname).toBe("/sign-in");

		// What the /sign-in page's script sends.
		const signIn = await worker.fetch(`${BASE}/api/auth/sign-in/email`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: BASE },
			body: JSON.stringify({ email, password: "correct horse battery", oauth_query: signInUrl.search.slice(1) }),
		});
		expect(signIn.status).toBe(200);
		const { url } = (await signIn.json()) as { url: string };
		expect(new URL(url, BASE).pathname).toBe("/consent");
	});

	it("continues to consent after creating an account on /sign-in", async () => {
		const signInUrl = await startFlowWithoutSession();
		// What the /sign-in page's script sends in "Create account" mode.
		const signUpResponse = await worker.fetch(`${BASE}/api/auth/sign-up/email`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: BASE },
			body: JSON.stringify({
				email: `new-${crypto.randomUUID()}@example.com`,
				password: "correct horse battery",
				name: "New",
				oauth_query: signInUrl.search.slice(1),
			}),
		});
		expect(signUpResponse.status).toBe(200);
		const { url } = (await signUpResponse.json()) as { url?: string };
		expect(new URL(url ?? "", BASE).pathname).toBe("/consent");
	});
});

describe("using another account", () => {
	it("signs the browser out, so the next connection asks who is signing in", async () => {
		const cookie = await signUp(`switcher-${crypto.randomUUID()}@example.com`, "Switcher");
		// What the consent page's "Not you? Use another account" link sends.
		const out = await worker.fetch(`${BASE}/api/auth/sign-out`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: BASE, cookie },
			body: "{}",
		});
		expect(out.status).toBe(200);
		const session = await worker.fetch(`${BASE}/api/auth/get-session`, { headers: { cookie } });
		expect(await session.json()).toBeNull();
		// Starting a connection now goes to /sign-in, not straight to consent as the old account.
		const signIn = await startFlowWithoutSession();
		expect(signIn.pathname).toBe("/sign-in");
	});

	it("shows the switch link on the consent page and the company picker", async () => {
		for (const path of ["/consent", "/select-company"]) {
			const html = await (await worker.fetch(`${BASE}${path}`)).text();
			expect(html, path).toContain("Not you? Use another account");
		}
	});
});
