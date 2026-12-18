import { env } from "cloudflare:workers";
import { buildAuth } from "./build-auth";

/**
 * A Better Auth instance for ONE request.
 *
 * Why not one instance for the whole Worker: Better Auth's plugins keep some state in memory,
 * for example the client-metadata (CIMD) plugin's cache and its list of fetches in flight. A
 * Worker copy serves many requests, and a promise started by one request can't be awaited by
 * another: when ChatGPT cancelled a sign-in mid-fetch, every later sign-in in that copy joined the
 * dead fetch and failed with HTTP 500 until the copy was recycled. A fresh instance per request
 * keeps nothing between requests (book lesson 17.4): every user, session, client and key lives in
 * D1, so building one is cheap and any copy of the Worker can answer any request.
 */
export function createAuth() {
	return buildAuth({
		database: env.AUTH_DB,
		baseURL: env.BETTER_AUTH_URL,
		secret: env.BETTER_AUTH_SECRET,
	});
}
