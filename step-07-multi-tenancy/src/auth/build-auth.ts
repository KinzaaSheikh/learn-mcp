import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { sso } from "@better-auth/sso";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { jwt } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins/organization";
import { adminAc, memberAc } from "better-auth/plugins/organization/access";
import { createCimdFetch } from "./cimd-fetch";

/** The two adapter calls our hooks make: just enough of Better Auth's database adapter. */
type HookAdapter = {
	create<T>(args: { model: string; data: Record<string, unknown> }): Promise<T>;
	findOne<T>(args: { model: string; where: { field: string; value: string }[] }): Promise<T | null>;
	count(args: { model: string; where: { field: string; value: string }[] }): Promise<number>;
};

/** Whether the user belongs to the company right now. */
async function isMemberOf(adapter: HookAdapter, userId: string, orgId: string): Promise<boolean> {
	const row = await adapter.findOne<{ id: string }>({
		model: "member",
		where: [
			{ field: "userId", value: userId },
			{ field: "organizationId", value: orgId },
		],
	});
	return row !== null;
}

export type AuthConfig = {
	/**
	 * The D1 binding in the Worker. Better Auth spots a D1 database (it has batch, exec and
	 * prepare) and uses its D1 dialect. The schema CLI passes an in-memory SQLite database instead.
	 */
	database: D1Database | BetterAuthOptions["database"];
	/** Public base URL of this Worker, e.g. https://learn-mcp-step-07.bad-mcp.workers.dev or http://localhost:8787. */
	baseURL: string;
	/** Signs session cookies and encrypts secrets at rest. Comes from .dev.vars locally and a Worker secret when deployed. */
	secret: string | undefined;
};

/**
 * Returns the ID of a company the user belongs to, creating a personal company (with the
 * user as its admin) if they belong to none yet.
 */
async function findOrCreatePersonalCompany(adapter: HookAdapter, userId: string): Promise<string> {
	const membership = await adapter.findOne<{ organizationId: string }>({
		model: "member",
		where: [{ field: "userId", value: userId }],
	});
	if (membership) return membership.organizationId;

	const user = await adapter.findOne<{ name: string; email: string }>({
		model: "user",
		where: [{ field: "id", value: userId }],
	});
	const now = new Date();
	// D1 has no interactive transactions, so these are two separate writes. The slug is unique,
	// so if two first sign-ins race, the second insert fails instead of making a second company.
	const company = await adapter.create<{ id: string }>({
		model: "organization",
		data: {
			name: `${user?.name || user?.email || "My"}'s company`,
			// The user ID makes the slug unique without asking the user to pick one.
			slug: `personal-${userId.toLowerCase()}`,
			createdAt: now,
		},
	});
	await adapter.create({
		model: "member",
		data: { organizationId: company.id, userId, role: "admin", createdAt: now },
	});
	return company.id;
}

/**
 * If this session is being created by an SSO sign-in through a provider linked to a company,
 * that company's ID. The SSO plugin adds the membership (as a member) right AFTER it creates the
 * session, so the session hook below must already know which company the person is landing in.
 * Only the provider the person actually signed in through counts, never their email's domain:
 * someone who signs up with a password and a company's domain gets no access to that company.
 */
export async function ssoCompanyFor(adapter: HookAdapter, context: unknown): Promise<string | null> {
	const ctx = context as { path?: string; params?: { providerId?: string } } | null | undefined;
	const providerId = ctx?.params?.providerId;
	if (!providerId || !ctx?.path?.startsWith("/sso/")) return null;
	const provider = await adapter.findOne<{ organizationId: string | null }>({
		model: "ssoProvider",
		where: [{ field: "providerId", value: providerId }],
	});
	return provider?.organizationId ?? null;
}

/** The MCP endpoint every access token is bound to (its audience). */
export function mcpResourceUrl(baseURL: string): string {
	return new URL("/mcp", baseURL).toString();
}

/**
 * Builds the Better Auth instance: the sign-in system, the companies and roles,
 * and the OAuth 2.1 authorization server that Claude and ChatGPT talk to.
 *
 * It takes its settings as arguments (instead of reading the Worker's env itself) so the
 * same function serves the Worker (src/auth/index.ts) and Better Auth's schema CLI
 * (auth.config.ts), which runs in Node and has no D1 binding.
 */
export function buildAuth(config: AuthConfig) {
	// The hooks below need Better Auth's database adapter, which exists only once the
	// instance is built. They run later, during requests, so they read it from here.
	let authContext: Promise<{ adapter: HookAdapter }> | undefined;
	const getAdapter = async () => {
		if (!authContext) throw new Error("Better Auth is not initialised yet.");
		return (await authContext).adapter;
	};

	// Fail closed on a missing or weak secret. Better Auth only refuses its built-in default
	// secret when NODE_ENV is "production", which a Worker doesn't set, so without this check a
	// deploy with no BETTER_AUTH_SECRET would quietly sign cookies with a secret anyone can read.
	if (!config.secret || config.secret.length < 32) {
		throw new Error("BETTER_AUTH_SECRET is missing or shorter than 32 characters. Set it with `cf workers secrets update BETTER_AUTH_SECRET`.");
	}

	// Rate limiting is on wherever the server is served over HTTPS (deployed), and off on
	// localhost, where the tests sign up dozens of users from one address in a few seconds.
	const isDeployed = new URL(config.baseURL).protocol === "https:";

	const auth = betterAuth({
		appName: "Stockroom sales (learn-mcp step 07)",
		baseURL: config.baseURL,
		secret: config.secret,
		database: config.database,

		// Slows down password guessing: by default 3 sign-in or sign-up attempts per 10 seconds
		// per address, and 100 requests per 10 seconds for everything else. Better Auth only turns
		// this on when NODE_ENV is "production", so we turn it on ourselves. The counters live in
		// D1 (the rateLimit table), because each copy of the Worker has its own memory.
		rateLimit: { enabled: isDeployed, storage: "database" },
		advanced: {
			// Count attempts per real visitor. Cloudflare sets cf-connecting-ip itself and a client
			// can't forge it, unlike x-forwarded-for, which a client could fill with any address.
			ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
		},

		// Sign-in method for people: email and password. It needs no third-party app or
		// keys, so every learner can test it. Step 4's optional SSO adds company sign-in later.
		emailAndPassword: {
			enabled: true,
			minPasswordLength: 10,
		},

		// Only our own pages may make browser requests that carry the session cookie.
		trustedOrigins: [config.baseURL],

		// A user's first sign-in creates their personal company, and every session starts in
		// one of the user's companies. Both happen in one hook, just before a session is saved.
		// (A user.create.after hook would be too late: Better Auth runs "after" hooks once
		// sign-up has finished, and sign-up creates the first session before that.)
		databaseHooks: {
			session: {
				create: {
					before: async (session, context) => {
						const adapter = await getAdapter();
						// Staff signing in through their company's SSO land in that company, and get no
						// personal company of their own.
						const ssoCompany = await ssoCompanyFor(adapter, context);
						if (ssoCompany) return { data: { ...session, activeOrganizationId: ssoCompany } };
						const orgId = await findOrCreatePersonalCompany(adapter, session.userId);
						// The OAuth flow later copies this into the access token (see
						// customAccessTokenClaims), so the company is fixed when a client connects.
						return { data: { ...session, activeOrganizationId: orgId } };
					},
				},
			},
		},

		// Registering an SSO provider must name the company it is for. The SSO plugin itself checks
		// that the caller is an admin of that company; a provider linked to no company would let
		// anyone with a session add a way to sign in that no company controls.
		hooks: {
			before: createAuthMiddleware(async (ctx) => {
				if (ctx.path === "/sso/register") {
					const body = ctx.body as { organizationId?: unknown } | undefined;
					if (typeof body?.organizationId !== "string" || body.organizationId === "") {
						throw new APIError("BAD_REQUEST", { message: "An SSO provider must be linked to your company: send organizationId." });
					}
				}
			}),
		},

		plugins: [
			// Companies (tenants) and roles. Better Auth calls a company an "organization".
			organization({
				// Only two roles in this bootcamp: admin and member. The creator of a company is its admin.
				roles: { admin: adminAc, member: memberAc },
				creatorRole: "admin",
				// Companies are created by the sign-up hook above, not by users through the API,
				// so nobody can make extra companies by calling /api/auth/organization/create.
				allowUserToCreateOrganization: false,
				// Invitations are made by the invite_member tool and accepted on /accept-invitation,
				// through the plugin's accept endpoint, which already insists that the signed-in user's
				// email matches the invitation. The server sends no email, so nothing proves that
				// address belongs to the person signing in: this also requires the email to be
				// verified (TENANCY.md, "Limits written down").
				requireEmailVerificationOnInvitation: true,
			}),

			// Single sign-on with a company's own identity provider (OIDC or SAML), linked to that
			// company's organization (step 7, prompt 6; TENANCY.md). A company admin registers the
			// provider with POST /api/auth/sso/register and their organizationId. Staff who then sign
			// in through it are added to that company with the member role: never admin, whatever the
			// identity provider says, because the role is ours to decide. An admin promotes people in
			// this server, not in the IdP. Someone already in the company keeps their role, and
			// someone with an open invitation accepts it instead.
			sso({
				organizationProvisioning: { defaultRole: "member", getRole: async () => "member" },
				// The provider's domain (for example stockroom-client.com) must be proven with a DNS
				// TXT record before anyone can sign in through it, so one company can't register
				// another company's domain and catch its staff's sign-ins.
				domainVerification: { enabled: true },
			}),

			// Signs access tokens as JWTs and publishes the public keys (JWKS), so the /mcp
			// endpoint can verify a token locally without a database lookup for each request.
			jwt(),

			// The OAuth 2.1 authorization server, set up for MCP. It serves the discovery
			// documents clients look for (/.well-known/oauth-protected-resource and
			// /.well-known/oauth-authorization-server), and binds every token to our /mcp URL.
			mcp({
				resource: mcpResourceUrl(config.baseURL),
				// Pages the user sees during the connector's sign-in. They are built with prompt 5.
				loginPage: "/sign-in",
				consentPage: "/consent",
				// After sign-in and before consent, decide which company this connection is for.
				// A user in several companies picks one on /select-company (the plugin's set-active
				// endpoint, which checks membership, then /oauth2/continue). A user in one company
				// goes straight on. A user in none sees a page that explains the problem.
				postLogin: {
					page: "/select-company",
					shouldRedirect: async ({ session, isContinuation }) => {
						const orgId = session.activeOrganizationId;
						if (typeof orgId !== "string" || orgId === "") return true;
						const adapter = await getAdapter();
						// The active company must be one the user still belongs to, picked or not.
						if (!(await isMemberOf(adapter, session.userId, orgId))) return true;
						// Back from the picker: the choice is made. Asking again here is what makes a
						// picker loop forever.
						if (isContinuation) return false;
						const companies = await adapter.count({ model: "member", where: [{ field: "userId", value: session.userId }] });
						return companies > 1;
					},
					// Consent is remembered per company, and this value reaches customAccessTokenClaims.
					// Membership is checked once more here, when the token's company is decided, so a
					// hand-made request can't name a company the user isn't in.
					consentReferenceId: async ({ session }) => {
						const orgId = session.activeOrganizationId;
						if (typeof orgId !== "string" || orgId === "") {
							throw new Error("This account belongs to no company, so it can't connect.");
						}
						if (!(await isMemberOf(await getAdapter(), session.userId, orgId))) {
							throw new Error("You are not a member of the company this connection is for.");
						}
						return orgId;
					},
				},
				// Put the chosen company in the token. The server reads it from the verified token,
				// never from a tool argument. The role is not put here: it is looked up on every
				// request, so removing or demoting someone takes effect on their next call.
				customAccessTokenClaims: ({ referenceId }) => ({ org_id: referenceId }),
				// Dynamic Client Registration, kept only as the fallback the 2026-07-28 spec still
				// allows for clients that don't use Client ID Metadata Documents. Public MCP clients
				// have no credentials to register with, so registration has to be unauthenticated.
				allowDynamicClientRegistration: true,
				allowUnauthenticatedClientRegistration: true,
			}),

			// Client ID Metadata Documents: the spec's preferred way for a client to identify
			// itself. Its client_id is an HTTPS URL to a JSON description, which we fetch.
			cimd({
				fetchClientMetadataResource: createCimdFetch(),
				// MCP 2026-07-28 requires client_name and redirect_uris in the document.
				metadataProfile: "mcp-2026-07-28",
			}),
		],
	});
	authContext = auth.$context;
	return auth;
}

export type Auth = ReturnType<typeof buildAuth>;
