import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { buildAuth } from "../src/auth/build-auth";
import { authorize, BASE, connectNewUser, REDIRECT_URI, signUp } from "./helpers/oauth";

/**
 * The security review (prompt 8): token validation, redirect URIs, the secret, rate limiting
 * and cross-origin requests. The CIMD fetcher's redirect and 304 tests are in auth.test.ts.
 */

const worker = exports.default!;
const PROTOCOL_VERSION = "2026-07-28";

function base64urlJson(value: unknown): string {
	return btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Calls who_am_i over /mcp with the given bearer token and any extra headers. */
function whoAmI(token: string, extraHeaders: Record<string, string> = {}): Promise<Response> {
	return worker.fetch(`${BASE}/mcp`, {
		method: "POST",
		headers: {
			host: "localhost",
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": PROTOCOL_VERSION,
			"mcp-method": "tools/call",
			"mcp-name": "who_am_i",
			...extraHeaders,
		},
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

function register(redirectUris: string[]): Promise<Response> {
	return worker.fetch(`${BASE}/api/auth/oauth2/register`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: BASE },
		body: JSON.stringify({
			client_name: "Security test client",
			redirect_uris: redirectUris,
			token_endpoint_auth_method: "none",
			grant_types: ["authorization_code"],
			response_types: ["code"],
		}),
	});
}

describe("token validation on /mcp", () => {
	it("rejects an unsigned token (alg none) even when its claims look right", async () => {
		const { userId, orgId } = await connectNewUser("Unsigned");
		const now = Math.floor(Date.now() / 1000);
		const header = base64urlJson({ alg: "none", typ: "JWT" });
		const payload = base64urlJson({ sub: userId, org_id: orgId, aud: `${BASE}/mcp`, iss: `${BASE}/api/auth`, iat: now, exp: now + 600 });
		const response = await whoAmI(`${header}.${payload}.`);
		expect(response.status).toBe(401);
	});

	it("rejects a real token whose claims were edited to point at another company", async () => {
		const victim = await connectNewUser("Victim");
		const attacker = await connectNewUser("Attacker");
		const [header, payload, signature] = attacker.accessToken.split(".");
		const claims = JSON.parse(atob(payload!.replace(/-/g, "+").replace(/_/g, "/")));
		const forged = `${header}.${base64urlJson({ ...claims, org_id: victim.orgId })}.${signature}`;
		expect((await whoAmI(forged)).status).toBe(401);
		// The untouched token still works, so the 401 above is about the edit.
		expect((await whoAmI(attacker.accessToken)).status).toBe(200);
	});

	it("rejects a token that wasn't issued for this server's /mcp resource", async () => {
		const cookie = await signUp(`no-resource-${crypto.randomUUID()}@example.com`);
		const { accessToken } = await authorize(cookie, null);
		expect((await whoAmI(accessToken)).status).toBe(401);
	});

	it("refuses a valid token sent from a web page on another site", async () => {
		const { accessToken } = await connectNewUser("Cross-site");
		const response = await whoAmI(accessToken, { origin: "https://evil.example" });
		expect(response.status).toBe(403);
	});
});

describe("redirect URIs", () => {
	it("refuses to register a plain-http redirect URI that isn't localhost", async () => {
		const response = await register(["http://evil.example/callback"]);
		expect(response.ok).toBe(false);
	});

	it("refuses to register a javascript: redirect URI", async () => {
		const response = await register(["javascript:alert(document.cookie)"]);
		expect(response.ok).toBe(false);
	});

	it("never sends the code to a redirect URI the client didn't register", async () => {
		const registration = await register([REDIRECT_URI]);
		expect(registration.ok).toBe(true);
		const { client_id: clientId } = (await registration.json()) as { client_id: string };
		const cookie = await signUp(`redirect-${crypto.randomUUID()}@example.com`);
		const query = new URLSearchParams({
			response_type: "code",
			client_id: clientId,
			redirect_uri: "https://evil.example/steal",
			scope: "openid",
			state: "s",
			code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
			code_challenge_method: "S256",
			resource: `${BASE}/mcp`,
		});
		const response = await worker.fetch(
			new Request(`${BASE}/api/auth/oauth2/authorize?${query}`, { headers: { cookie }, redirect: "manual" }),
		);
		const location = response.headers.get("location") ?? "";
		expect(location).not.toContain("evil.example");
	});
});

describe("the signing secret", () => {
	it("refuses to start without a secret, or with a short one", () => {
		const base = { database: env.AUTH_DB, baseURL: BASE };
		expect(() => buildAuth({ ...base, secret: undefined })).toThrow(/BETTER_AUTH_SECRET/);
		expect(() => buildAuth({ ...base, secret: "too-short" })).toThrow(/BETTER_AUTH_SECRET/);
	});
});

describe("password guessing", () => {
	it("limits sign-in attempts per address on the deployed (HTTPS) server", async () => {
		const deployedUrl = "https://stockroom.example";
		const deployed = buildAuth({ database: env.AUTH_DB, baseURL: deployedUrl, secret: "x".repeat(40) });
		const attempt = (ip: string) =>
			deployed.handler(
				new Request(`${deployedUrl}/api/auth/sign-in/email`, {
					method: "POST",
					headers: { "content-type": "application/json", origin: deployedUrl, "cf-connecting-ip": ip },
					body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password-123" }),
				}),
			);
		const statuses = [];
		for (let i = 0; i < 4; i++) statuses.push((await attempt("203.0.113.7")).status);
		expect(statuses.slice(0, 3)).toEqual([401, 401, 401]);
		expect(statuses[3]).toBe(429);
		// Someone else, at another address, is not locked out.
		expect((await attempt("198.51.100.9")).status).toBe(401);
	});
});

describe("cross-origin requests", () => {
	it("refuses cookie sign-in requests from another site", async () => {
		const response = await worker.fetch(`${BASE}/api/auth/sign-in/email`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: "https://evil.example" },
			body: JSON.stringify({ email: "someone@example.com", password: "whatever-password" }),
		});
		expect(response.status).toBe(403);
		expect(response.headers.get("access-control-allow-origin")).toBeNull();
	});
});
