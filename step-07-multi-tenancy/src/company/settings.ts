import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import type { TenantContext } from "../tenant/context";
import { tenantKey } from "../tenant/keys";

/**
 * Per-company settings (book lesson 19.11): stored in Neon (public.company_settings, under
 * row-level security, through the tenant router) and cached in Workers KV under
 * tenantKey(ctx, "settings"), which is "org:<orgId>:settings". Neon is the source of truth: the
 * cache is filled on a read and deleted on every update.
 *
 * KV is eventually consistent: after an update, the location that served it sees the change at
 * once, and other locations within about a minute. That is fine for settings; anything that must
 * be exact (a limit, a quota) belongs in a Durable Object from step 11.
 */

export const SettingsSchema = z.object({
	currency: z.string().regex(/^[A-Z]{3}$/),
	fiscal_year_start_month: z.number().int().min(1).max(12),
	sales_threshold: z.string().regex(/^\d+\.\d{2}$/),
	updated_at: z.string(),
});
export type CompanySettings = z.infer<typeof SettingsSchema>;

export type SettingsPatch = { currency?: string; fiscal_year_start_month?: number; sales_threshold?: number };

/** How long a cached copy may live even if nobody updates the settings. */
const CACHE_TTL_SECONDS = 60 * 60;

type Ctx = Pick<TenantContext, "orgId" | "databaseBinding">;

const SELECT = `select currency, fiscal_year_start_month, sales_threshold::text,
	to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as updated_at
	from public.company_settings where org_id = $1`;

/** The company's settings, from the cache if it has them, else from Neon. null if none are set yet. */
export async function readSettings(ctx: Ctx): Promise<CompanySettings | null> {
	const key = tenantKey(ctx, "settings");
	// A cached value that doesn't match the schema (an old shape, a bad write) is ignored, not trusted.
	const cached = SettingsSchema.safeParse(await env.CACHE.get(key, "json"));
	if (cached.success) return cached.data;

	const row = await forTenant(ctx, async (client) => {
		const { rows } = await client.query<CompanySettings>(SELECT, [ctx.orgId]);
		return rows[0] ?? null;
	});
	// Only real settings are cached: "none yet" is not, so the first update shows at once.
	if (row) await env.CACHE.put(key, JSON.stringify(row), { expirationTtl: CACHE_TTL_SECONDS });
	return row;
}

/**
 * Changes the given settings. The first time, all three are needed (there is no shared default
 * to fill a gap from). Returns the new settings, or a reason the caller can show.
 */
export async function updateSettings(ctx: Ctx, userId: string, patch: SettingsPatch): Promise<{ settings: CompanySettings } | { error: string }> {
	const result = await forTenant(ctx, async (client) => {
		// Lock the row, so two admins updating at once don't overwrite each other's other fields.
		const existing = await client.query<{ currency: string }>("select currency from public.company_settings where org_id = $1 for update", [ctx.orgId]);
		if (existing.rows.length === 0) {
			if (patch.currency === undefined || patch.fiscal_year_start_month === undefined || patch.sales_threshold === undefined) {
				return { error: "Your company has no settings yet, so set all three the first time: currency, fiscal_year_start_month and sales_threshold." };
			}
			await client.query(
				`insert into public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
				values ($1, $2, $3, $4, $5)`,
				[ctx.orgId, patch.currency, patch.fiscal_year_start_month, patch.sales_threshold, userId],
			);
		} else {
			// coalesce keeps a field that wasn't given; every value is a bound parameter.
			await client.query(
				`update public.company_settings set
					currency = coalesce($2, currency),
					fiscal_year_start_month = coalesce($3, fiscal_year_start_month),
					sales_threshold = coalesce($4, sales_threshold),
					updated_by = $5, updated_at = now()
				where org_id = $1`,
				[ctx.orgId, patch.currency ?? null, patch.fiscal_year_start_month ?? null, patch.sales_threshold ?? null, userId],
			);
		}
		const { rows } = await client.query<CompanySettings>(SELECT, [ctx.orgId]);
		return { settings: rows[0]! };
	});
	// After the commit: clear the cache, so the next read fetches the new settings from Neon.
	if ("settings" in result) await env.CACHE.delete(tenantKey(ctx, "settings"));
	return result;
}
