import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ssoCompanyFor } from "../src/auth/build-auth";
import { BASE, connectNewUser, signUp } from "./helpers/oauth";

// Per-company single sign-on (step 7, prompt 6): a company's OIDC identity provider is linked to
// its organization. These tests cover registration (only that company's admin, always linked to a
// company) and where an SSO sign-in lands. A full OIDC round trip needs a real identity provider,
// so it is tested by hand (TENANCY.md).

const worker = exports.default!;

function register(cookie: string, body: Record<string, unknown>): Promise<Response> {
	return worker.fetch(`${BASE}/api/auth/sso/register`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: BASE, cookie },
		body: JSON.stringify(body),
	});
}

/** A provider registration as a company admin would send it, with explicit endpoints (no discovery). */
function oidcProvider(domain: string, organizationId?: string): Record<string, unknown> {
	return {
		providerId: `idp-${crypto.randomUUID().slice(0, 8)}`,
		issuer: `https://login.${domain}`,
		domain,
		...(organizationId ? { organizationId } : {}),
		oidcConfig: {
			clientId: "stockroom-test-client",
			clientSecret: "test-only-client-secret",
			skipDiscovery: true,
			authorizationEndpoint: `https://login.${domain}/authorize`,
			tokenEndpoint: `https://login.${domain}/token`,
			jwksEndpoint: `https://login.${domain}/jwks`,
			pkce: true,
		},
	};
}

const domain = () => `client-${crypto.randomUUID().slice(0, 8)}.test`;

describe("registering a company's identity provider", () => {
	it("links the provider to the admin's company, with the domain not yet verified", async () => {
		const admin = await connectNewUser("SSO Admin");
		const body = oidcProvider(domain(), admin.orgId);
		const response = await register(admin.cookie, body);
		expect(response.status, await response.clone().text()).toBe(200);

		const row = await env.AUTH_DB.prepare(`select organizationId, domainVerified from ssoProvider where providerId = ?`).bind(body.providerId).first();
		expect(row).toEqual({ organizationId: admin.orgId, domainVerified: 0 });
	});

	it("refuses a provider linked to no company", async () => {
		const admin = await connectNewUser("No Company SSO");
		const response = await register(admin.cookie, oidcProvider(domain()));
		expect(response.status).toBe(400);
		expect(await response.text()).toMatch(/linked to your company/);
	});

	it("refuses a member, and an admin of another company", async () => {
		const owner = await connectNewUser("SSO Owner");
		const member = await connectNewUser("SSO Member");
		await env.AUTH_DB.prepare(`insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)`)
			.bind(crypto.randomUUID(), owner.orgId, member.userId, new Date().toISOString())
			.run();
		expect((await register(member.cookie, oidcProvider(domain(), owner.orgId))).status).toBe(403);

		// Someone outside the company is refused too (the plugin answers 400: not a member).
		const stranger = await connectNewUser("SSO Stranger");
		expect([400, 403]).toContain((await register(stranger.cookie, oidcProvider(domain(), owner.orgId))).status);
		const rows = await env.AUTH_DB.prepare(`select count(*) as n from ssoProvider where organizationId = ?`).bind(owner.orgId).first<{ n: number }>();
		expect(rows?.n).toBe(0);
	});
});

describe("where an SSO sign-in lands", () => {
	it("lands a sign-in through a company's provider in that company", async () => {
		const admin = await connectNewUser("Landing Co");
		const body = oidcProvider(domain(), admin.orgId);
		await register(admin.cookie, body);
		const adapter = (await import("../src/auth")).createAuth().$context.then((c) => c.adapter);
		const context = { path: "/sso/callback/:providerId", params: { providerId: body.providerId } };
		expect(await ssoCompanyFor((await adapter) as never, context)).toBe(admin.orgId);
	});

	it("doesn't land a password sign-up in a company because of its email domain", async () => {
		const admin = await connectNewUser("Domain Co");
		const d = domain();
		await register(admin.cookie, oidcProvider(d, admin.orgId));
		// Mark the domain verified, as if the company had proven it: still no access by domain alone.
		await env.AUTH_DB.prepare(`update ssoProvider set domainVerified = 1 where domain = ?`).bind(d).run();

		const email = `someone@${d}`;
		await signUp(email, "Same Domain");
		const companies = await env.AUTH_DB.prepare(`select m.organizationId from member m join "user" u on u.id = m.userId where u.email = ?`)
			.bind(email)
			.all<{ organizationId: string }>();
		expect(companies.results.map((r) => r.organizationId)).not.toContain(admin.orgId);
		expect(companies.results).toHaveLength(1); // their own personal company only
	});

	it("ignores a session that wasn't made by an SSO callback", async () => {
		const adapter = await (await import("../src/auth")).createAuth().$context.then((c) => c.adapter);
		expect(await ssoCompanyFor(adapter as never, { path: "/sign-up/email", params: {} })).toBeNull();
		expect(await ssoCompanyFor(adapter as never, null)).toBeNull();
		expect(await ssoCompanyFor(adapter as never, { path: "/sso/callback/:providerId", params: { providerId: "no-such-provider" } })).toBeNull();
	});
});
