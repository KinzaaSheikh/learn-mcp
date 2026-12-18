import { env } from "cloudflare:workers";
import type { TenantContext } from "./context";

/**
 * Sealed handles: opaque strings the server gives the model and gets back later, such as
 * list_orders' next_cursor. The model can copy one anywhere, so a handle is signed and bound
 * to the company and user it was made for, and refused if either differs (book lesson
 * 18.12, rule 4). Even someone in the same company is refused: a cursor shows where another
 * person was in a list.
 *
 * Format: base64url(JSON payload) + "." + base64url(HMAC-SHA256 of that text).
 * The payload is readable (it holds no secret), but any change breaks the signature.
 */

export type HandleOwner = Pick<TenantContext, "orgId" | "userId">;

type Payload = { v: 1; p: string; o: string; u: string; x: number; d: unknown };

/** How long a handle stays valid. Long enough to page through a list, short enough not to linger. */
const LIFETIME_MS = 24 * 60 * 60 * 1000;

const encoder = new TextEncoder();

function toBase64url(bytes: Uint8Array): string {
	let text = "";
	for (const byte of bytes) text += String.fromCharCode(byte);
	return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array {
	const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
	return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/**
 * The signing key, derived from BETTER_AUTH_SECRET with HKDF and a label of its own, so no
 * new secret has to be set and the derived key is useless for anything Better Auth signs.
 * Derived per call, not cached in module scope: it is cheap, and nothing request-shaped lives
 * between requests.
 */
async function signingKey(): Promise<CryptoKey> {
	const secret = await crypto.subtle.importKey("raw", encoder.encode(env.BETTER_AUTH_SECRET), "HKDF", false, ["deriveKey"]);
	return crypto.subtle.deriveKey(
		{ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode("learn-mcp sealed handles v1") },
		secret,
		{ name: "HMAC", hash: "SHA-256", length: 256 },
		false,
		["sign", "verify"],
	);
}

/** Seals `data` for this company and user, for one purpose (so a handle for one tool can't be replayed to another). */
export async function sealHandle(owner: HandleOwner, purpose: string, data: unknown, now = Date.now()): Promise<string> {
	const payload: Payload = { v: 1, p: purpose, o: owner.orgId, u: owner.userId, x: now + LIFETIME_MS, d: data };
	const body = toBase64url(encoder.encode(JSON.stringify(payload)));
	const signature = new Uint8Array(await crypto.subtle.sign("HMAC", await signingKey(), encoder.encode(body)));
	return `${body}.${toBase64url(signature)}`;
}

/**
 * Opens a handle. Refuses one that is malformed, changed, expired, for another purpose, or
 * made for another company or user, and says only that it was refused, never why, so the
 * reply can't reveal whose handle it was.
 */
export async function openHandle(owner: HandleOwner, purpose: string, handle: string, now = Date.now()): Promise<{ ok: true; data: unknown } | { ok: false }> {
	const [body, signature, extra] = handle.split(".");
	if (!body || !signature || extra !== undefined) return { ok: false };
	let payload: Payload;
	try {
		// crypto.subtle.verify compares in constant time, so timing can't reveal a valid signature.
		const valid = await crypto.subtle.verify("HMAC", await signingKey(), fromBase64url(signature), encoder.encode(body));
		if (!valid) return { ok: false };
		payload = JSON.parse(new TextDecoder().decode(fromBase64url(body))) as Payload;
	} catch {
		return { ok: false };
	}
	if (payload.v !== 1 || payload.p !== purpose || payload.o !== owner.orgId || payload.u !== owner.userId) return { ok: false };
	if (typeof payload.x !== "number" || payload.x < now) return { ok: false };
	return { ok: true, data: payload.d };
}
