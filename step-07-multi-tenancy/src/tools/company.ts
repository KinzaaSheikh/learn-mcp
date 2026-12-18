import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { inviteMember, listMyCompanies, removeMember } from "../company/members";
import { readSettings, updateSettings } from "../company/settings";
import { getTenant } from "../tenant/context";
import { storeError, toolError } from "./errors";

/**
 * The company tools (step 7, prompt 5). Every one acts on the company in the tenant context, the
 * one this connection was made for. None takes a company or user ID, and none switches company:
 * to work in another company, the user reconnects and picks it.
 *
 * The admin-only tools check the role from the tenant context, which was read from the membership
 * table on this very request, and answer a member with a clear 403-style error that says what to do.
 */

/** The tool equivalent of HTTP 403: signed in, but not allowed. Reveals nothing about the company. */
function forbidden(action: string, role: string) {
	return toolError(`403 Forbidden: only company admins can ${action}, and your role is "${role}". Ask an admin of your company to do it.`);
}

const email = z
	.email({ error: "That isn't an email address." })
	.max(254)
	.transform((value) => value.trim().toLowerCase());

const settingsShape = z.object({
	currency: z.string().describe("ISO 4217 currency code, such as PKR or USD."),
	fiscal_year_start_month: z.number().int().describe("The month the financial year starts, 1 (January) to 12 (December)."),
	sales_threshold: z.string().describe("The order total, in the company's currency, above which a sale counts as large, with two decimals."),
	updated_at: z.string().describe("When the settings last changed, ISO 8601 UTC."),
});

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function describeSettings(s: z.infer<typeof settingsShape>): string {
	return `Currency ${s.currency}; financial year starts in ${MONTHS[s.fiscal_year_start_month - 1]}; sales above ${s.currency} ${s.sales_threshold} count as large. Last changed ${s.updated_at}.`;
}

export function registerCompanyTools(server: McpServer): void {
	server.registerTool(
		"list_my_companies",
		{
			title: "List my companies",
			description:
				"List every company the signed-in user belongs to, with their role in each, and which one this connection works in. Use this when the user asks which companies they can access or how to work in another company. This tool cannot switch company: a connection works in one company for its whole life, so to use another, the user disconnects and reconnects this server in their AI app and picks that company when asked.",
			inputSchema: z.strictObject({}),
			outputSchema: z.object({
				companies: z.array(z.object({ id: z.string(), name: z.string(), role: z.enum(["admin", "member"]), current: z.boolean() })),
				current_company: z.string().describe("The name of the company this connection works in."),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async () => {
			const tenant = getTenant();
			let rows;
			try {
				rows = await listMyCompanies(tenant);
			} catch (error) {
				return storeError("list_my_companies", error, "Nothing was changed. Try again in a moment.");
			}
			const companies = rows.map((c) => ({ id: c.id, name: c.name, role: c.role === "admin" ? ("admin" as const) : ("member" as const), current: c.id === tenant.orgId }));
			const current = companies.find((c) => c.current)?.name ?? "your company";
			const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? " ← this connection" : ""}`);
			const others = companies.length > 1
				? "\nTo work in another of these companies, disconnect and reconnect this server in your AI app, then pick that company on the sign-in page. No tool can switch company."
				: "";
			return {
				content: [{ type: "text", text: `You belong to ${companies.length} compan${companies.length === 1 ? "y" : "ies"}:\n${lines.join("\n")}\nThis connection works in ${current}.${others}` }],
				structuredContent: { companies, current_company: current },
			};
		},
	);

	server.registerTool(
		"get_company_settings",
		{
			title: "Get company settings",
			description:
				"Show the company's settings: its currency, the month its financial year starts, and the sales threshold above which an order counts as large. Use this before reporting money or fiscal-year figures, or when the user asks about the settings. Any member can read them.",
			inputSchema: z.strictObject({}),
			outputSchema: z.object({ settings: settingsShape.nullable().describe("null if no admin has set them yet.") }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async () => {
			let settings;
			try {
				settings = await readSettings(getTenant());
			} catch (error) {
				return storeError("get_company_settings", error, "Nothing was changed. Try again in a moment.");
			}
			const text = settings
				? describeSettings(settings)
				: "Your company has no settings yet. An admin can set the currency, financial-year start month and sales threshold with update_company_settings.";
			return { content: [{ type: "text", text }], structuredContent: { settings } };
		},
	);

	server.registerTool(
		"update_company_settings",
		{
			title: "Update company settings",
			description:
				"Admins only. Change one or more of the company's settings: currency, the month its financial year starts, and the sales threshold. Give only what changes; the first time, give all three. It replaces the old values, so confirm the new values with the user first. Members get a 403 error.",
			inputSchema: z
				.strictObject({
					currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, { error: "currency must be a three-letter ISO 4217 code, such as PKR or USD." }).optional().describe("ISO 4217 currency code, such as PKR or USD."),
					fiscal_year_start_month: z.number().int().min(1).max(12).optional().describe("The month the financial year starts, 1 (January) to 12 (December). Pakistan's starts in July (7)."),
					sales_threshold: z.number().min(0).max(1_000_000_000_000).multipleOf(0.01).optional().describe("The order total, in the company's currency, above which a sale counts as large. Up to two decimals."),
				})
				.refine((v) => v.currency !== undefined || v.fiscal_year_start_month !== undefined || v.sales_threshold !== undefined, {
					message: "Give at least one setting to change.",
				}),
			outputSchema: z.object({ settings: settingsShape }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		},
		async (patch) => {
			const tenant = getTenant();
			if (tenant.role !== "admin") return forbidden("change company settings", tenant.role);
			let result;
			try {
				result = await updateSettings(tenant, tenant.userId, patch);
			} catch (error) {
				return storeError("update_company_settings", error, "The settings were not changed. Try again in a moment.");
			}
			if ("error" in result) return toolError(result.error);
			return { content: [{ type: "text", text: `Settings saved. ${describeSettings(result.settings)}` }], structuredContent: { settings: result.settings } };
		},
	);

	server.registerTool(
		"invite_member",
		{
			title: "Invite someone to the company",
			description:
				"Admins only. Invite a person, by email, to join the company as a member or an admin. The server sends no email: it returns an accept link for the admin to send them. The invitee must sign in to this server with that same email address, and the address must be verified, before they can accept. Inviting someone with an open invitation renews it. Members get a 403 error.",
			inputSchema: z.strictObject({
				email: email.describe("The invitee's email address. They must sign in with exactly this address to accept."),
				role: z.enum(["member", "admin"]).default("member").describe("Their role once they join. Leave it as member unless the user asks for an admin."),
			}),
			outputSchema: z.object({
				email: z.string(),
				role: z.enum(["admin", "member"]),
				expires_at: z.string().describe("When the invitation stops working, ISO 8601 UTC."),
				accept_url: z.string().describe("The link to send to the invitee."),
				renewed: z.boolean().describe("true if an open invitation to this address was renewed rather than created."),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async ({ email: address, role }) => {
			const tenant = getTenant();
			if (tenant.role !== "admin") return forbidden("invite people", tenant.role);
			let result;
			try {
				result = await inviteMember(tenant, address, role);
			} catch (error) {
				return storeError("invite_member", error, "No invitation was made. Try again in a moment.");
			}
			if (!result.ok) return toolError(result.reason);
			return {
				content: [
					{
						type: "text",
						text: `${result.renewed ? "Renewed the invitation" : "Invited"} ${result.email} as ${result.role}, valid until ${result.expiresAt}. The server sends no email, so send them this link yourself: ${result.acceptUrl}\nThey must sign in with ${result.email}, and that address must be verified, to accept.`,
					},
				],
				structuredContent: { email: result.email, role: result.role, expires_at: result.expiresAt, accept_url: result.acceptUrl, renewed: result.renewed },
			};
		},
	);

	server.registerTool(
		"remove_member",
		{
			title: "Remove someone from the company",
			description:
				"Admins only. Remove a person, by email, from the company, and cancel any open invitation to that address. They lose access on their very next request, and their AI app must sign in again. This can't be undone except by inviting them again, so confirm the email with the user first. You can't remove yourself. Members get a 403 error.",
			inputSchema: z.strictObject({
				email: email.describe("The email address of the person to remove, as list_company_members shows it."),
			}),
			outputSchema: z.object({ email: z.string(), cancelled_invitations: z.number().int() }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		},
		async ({ email: address }) => {
			const tenant = getTenant();
			if (tenant.role !== "admin") return forbidden("remove people", tenant.role);
			let result;
			try {
				result = await removeMember(tenant, address);
			} catch (error) {
				return storeError("remove_member", error, "Nobody was removed. Try again in a moment.");
			}
			if (!result.ok) return toolError(result.reason);
			return {
				content: [{ type: "text", text: `Removed ${result.email} from your company. They lose access on their next request.${result.cancelledInvitations ? ` Cancelled ${result.cancelledInvitations} open invitation.` : ""}` }],
				structuredContent: { email: result.email, cancelled_invitations: result.cancelledInvitations },
			};
		},
	);
}
