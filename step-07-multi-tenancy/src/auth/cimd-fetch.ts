import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * How the auth server fetches a client's Client ID Metadata Document (CIMD).
 *
 * When Claude or ChatGPT connects, its client_id is a URL, such as
 * https://chatgpt.com/oauth/client.json. Our server fetches that URL to learn the
 * client's name and redirect URIs. Fetching a URL that a stranger chose is a classic
 * server-side request forgery (SSRF) risk, so Better Auth asks the app to supply a fetch
 * that cannot be pointed at private addresses and never follows redirects.
 *
 * Why plain fetch() is enough on Workers: a Worker's outbound fetch goes out through
 * Cloudflare's network to the public internet only. It cannot reach localhost, private
 * ranges (10.x, 192.168.x) or cloud metadata addresses, so the DNS pinning that
 * @better-auth/cimd/node does by hand is done for us by the platform. Better Auth also
 * rejects client_id URLs whose host is a private or loopback address before calling this.
 *
 * What we still must do ourselves: refuse redirects. A trusted-looking URL could
 * redirect somewhere else, so redirect: "manual" makes fetch hand back the 3xx instead
 * of following it, and we turn every redirect into an error. 304 Not Modified is not a
 * redirect: Better Auth sends If-None-Match to revalidate a cached document and expects
 * a 304 back when it hasn't changed, so it passes through.
 */
export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class CimdRedirectRefusedError extends Error {
	constructor(url: string, status: number) {
		super(`Refused to follow HTTP ${status} redirect from client metadata document ${url}`);
		this.name = "CimdRedirectRefusedError";
	}
}

/** Builds the fetcher. Taking fetch as a parameter lets the tests swap in a fake network. */
export function createCimdFetch(fetchImpl: typeof fetch = fetch): ClientMetadataResourceFetch {
	return async (input, init) => {
		const response = await fetchImpl(input, { ...init, redirect: "manual" });
		if (REDIRECT_STATUSES.has(response.status)) {
			await response.body?.cancel();
			const url = input instanceof Request ? input.url : String(input);
			throw new CimdRedirectRefusedError(url, response.status);
		}
		return response;
	};
}
