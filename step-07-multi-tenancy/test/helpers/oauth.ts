import { exports } from "cloudflare:workers";

/**
 * Connects a test "AI app" to the Worker the way Claude or ChatGPT does, over the real
 * OAuth flow, and returns the access token. No shortcuts: sign up, register a client,
 * authorize with PKCE, consent, then exchange the code for a token. If any step of the
 * auth setup breaks, every test that needs a token fails here.
 */

export const BASE = "http://localhost:8787";
export const REDIRECT_URI = "https://client.example/callback";

const worker = exports.default!;

export type Connection = { accessToken: string; userId: string; orgId: string; cookie: string };

function base64url(bytes: ArrayBuffer): string {
	return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Reads a JWT's claims (without checking it). An opaque token, which is not a JWT, has none. */
function decodeClaims(jwt: string): Record<string, unknown> {
	if (jwt.split(".").length !== 3) return {};
	const payload = jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
	return JSON.parse(atob(payload)) as Record<string, unknown>;
}

async function postJson(path: string, body: unknown, cookie?: string): Promise<Response> {
	const headers: Record<string, string> = { "content-type": "application/json", origin: BASE };
	if (cookie) headers.cookie = cookie;
	return worker.fetch(new Request(`${BASE}${path}`, { method: "POST", headers, body: JSON.stringify(body) }));
}

async function expectOk(response: Response, step: string): Promise<Response> {
	if (!response.ok) throw new Error(`${step} failed with HTTP ${response.status}: ${await response.text()}`);
	return response;
}

/** Signs up a new user (which also creates their personal company) and returns the session cookie. */
export async function signUp(email: string, name = "Test User"): Promise<string> {
	const response = await expectOk(await postJson("/api/auth/sign-up/email", { email, password: "correct horse battery", name }), "sign-up");
	return response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

/**
 * Runs the OAuth flow for a signed-in user (given their session cookie). By default the token
 * is requested for our /mcp resource; pass null to leave the resource out (a security test).
 */
export async function authorize(
	cookie: string,
	resource: string | null = `${BASE}/mcp`,
	pickCompany?: string,
): Promise<{ accessToken: string; claims: Record<string, unknown> }> {
	// 1. Register a client. (Claude and ChatGPT use a Client ID Metadata Document instead, which
	//    would need a real HTTPS URL to fetch; Dynamic Client Registration needs no network.)
	const registration = await expectOk(
		await postJson("/api/auth/oauth2/register", {
			client_name: "Test AI app",
			redirect_uris: [REDIRECT_URI],
			token_endpoint_auth_method: "none",
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
		}),
		"client registration",
	);
	const { client_id: clientId } = (await registration.json()) as { client_id: string };

	// 2. Authorize with PKCE, already signed in, so Better Auth sends us to the consent page.
	const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
	const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
	const query = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: REDIRECT_URI,
		scope: "openid offline_access",
		state: "test-state",
		code_challenge: challenge,
		code_challenge_method: "S256",
	});
	if (resource) query.set("resource", resource);
	const authorizeResponse = await worker.fetch(
		new Request(`${BASE}/api/auth/oauth2/authorize?${query}`, { headers: { cookie }, redirect: "manual" }),
	);
	let consentUrl = new URL(authorizeResponse.headers.get("location") ?? "", BASE);
	// A user in several companies is sent to the company picker first: pick, as the page does
	// (set-active, then /oauth2/continue), and carry on to consent.
	if (consentUrl.pathname === "/select-company") {
		if (!pickCompany) throw new Error("This user belongs to several companies: pass pickCompany to authorize().");
		await expectOk(await postJson("/api/auth/organization/set-active", { organizationId: pickCompany }, cookie), "picking a company");
		const continued = await expectOk(
			await postJson("/api/auth/oauth2/continue", { postLogin: true, oauth_query: consentUrl.search.slice(1) }, cookie),
			"continuing after the picker",
		);
		consentUrl = new URL(((await continued.json()) as { url: string }).url, BASE);
	}
	if (consentUrl.pathname !== "/consent") throw new Error(`Expected a redirect to /consent, got ${consentUrl}`);

	// 3. Consent, exactly as the /consent page's Allow button does.
	const consent = await expectOk(
		await postJson("/api/auth/oauth2/consent", { accept: true, oauth_query: consentUrl.search.slice(1) }, cookie),
		"consent",
	);
	const { url } = (await consent.json()) as { url: string };
	const code = new URL(url).searchParams.get("code");
	if (!code) throw new Error(`Consent returned no code: ${url}`);

	// 4. Exchange the code for tokens.
	const tokenResponse = await expectOk(
		await worker.fetch(
			new Request(`${BASE}/api/auth/oauth2/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					code,
					redirect_uri: REDIRECT_URI,
					client_id: clientId,
					code_verifier: verifier,
					...(resource ? { resource } : {}),
				}),
			}),
		),
		"token exchange",
	);
	const { access_token: accessToken } = (await tokenResponse.json()) as { access_token: string };
	return { accessToken, claims: decodeClaims(accessToken) };
}

/** A brand-new user, signed up and connected. */
export async function connectNewUser(name = "Test User"): Promise<Connection> {
	const cookie = await signUp(`user-${crypto.randomUUID()}@example.com`, name);
	const { accessToken, claims } = await authorize(cookie);
	return { accessToken, userId: String(claims.sub), orgId: String(claims.org_id), cookie };
}

let shared: Promise<Connection> | undefined;

/** One connected user shared by a test file, for tests that only need *a* valid token. */
export function sharedConnection(): Promise<Connection> {
	shared ??= connectNewUser("Shared Test User");
	return shared;
}
