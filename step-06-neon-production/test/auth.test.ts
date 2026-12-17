import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { CimdRedirectRefusedError, createCimdFetch } from "../src/auth/cimd-fetch";

const BASE = "http://localhost:8787";

// The Worker under test, called in-process.
const worker = exports.default!;

function get(path: string): Promise<Response> {
	return worker.fetch(new Request(`${BASE}${path}`));
}

describe("Client ID Metadata Document fetcher", () => {
	const docUrl = "https://client.example/oauth/client.json";

	it.each([301, 302, 303, 307, 308])("refuses an HTTP %i redirect", async (status) => {
		const cimdFetch = createCimdFetch(async () => new Response(null, { status, headers: { location: "https://evil.example/" } }));
		await expect(cimdFetch(docUrl)).rejects.toBeInstanceOf(CimdRedirectRefusedError);
	});

	it("lets 304 Not Modified through, so a cached document can be revalidated", async () => {
		const cimdFetch = createCimdFetch(async () => new Response(null, { status: 304 }));
		const response = await cimdFetch(docUrl, { headers: { "if-none-match": '"v1"' } });
		expect(response.status).toBe(304);
	});

	it("returns a 200 document and never asks fetch to follow redirects", async () => {
		let seenRedirect: RequestInit["redirect"];
		const cimdFetch = createCimdFetch(async (_input, init) => {
			seenRedirect = init?.redirect;
			return Response.json({ client_name: "Test client" });
		});
		// Even if a caller asks for "follow", the fetcher overrides it.
		const response = await cimdFetch(docUrl, { redirect: "follow" });
		expect(response.status).toBe(200);
		expect(seenRedirect).toBe("manual");
	});
});

describe("OAuth discovery", () => {
	it("publishes protected resource metadata for /mcp", async () => {
		const response = await get("/.well-known/oauth-protected-resource/mcp");
		expect(response.status).toBe(200);
		const metadata = await response.json<{ resource: string; authorization_servers: string[] }>();
		expect(metadata.resource).toBe(`${BASE}/mcp`);
		expect(metadata.authorization_servers.length).toBe(1);
	});

	it("publishes authorization server metadata with CIMD and the DCR fallback", async () => {
		const prm = await (await get("/.well-known/oauth-protected-resource/mcp")).json<{ authorization_servers: string[] }>();
		const issuer = new URL(prm.authorization_servers[0]!);
		// RFC 8414: the well-known path goes before the issuer's own path.
		const path = `/.well-known/oauth-authorization-server${issuer.pathname.replace(/\/$/, "")}`;
		const response = await get(path);
		expect(response.status).toBe(200);
		const metadata = await response.json<Record<string, unknown>>();
		expect(metadata.issuer).toBe(prm.authorization_servers[0]);
		expect(metadata.client_id_metadata_document_supported).toBe(true);
		expect(metadata.registration_endpoint).toBeTypeOf("string");
		expect(metadata.code_challenge_methods_supported).toContain("S256");
	});
});

describe("companies on sign-up", () => {
	it("gives a new user a personal company where they are admin, and starts the session in it", async () => {
		const email = `ada-${crypto.randomUUID()}@example.com`;
		const response = await worker.fetch(
			new Request(`${BASE}/api/auth/sign-up/email`, {
				method: "POST",
				headers: { "content-type": "application/json", origin: BASE },
				body: JSON.stringify({ email, password: "correct horse battery", name: "Ada" }),
			}),
		);
		expect(response.status).toBe(200);

		const row = await env.AUTH_DB.prepare(
			`select o.name as company, m.role as role, s.activeOrganizationId as active, o.id as orgId
			 from "user" u
			 join member m on m.userId = u.id
			 join organization o on o.id = m.organizationId
			 join session s on s.userId = u.id
			 where u.email = ?`,
		)
			.bind(email)
			.first<{ company: string; role: string; active: string; orgId: string }>();

		expect(row).not.toBeNull();
		expect(row!.company).toBe("Ada's company");
		expect(row!.role).toBe("admin");
		expect(row!.active).toBe(row!.orgId);
	});
});
