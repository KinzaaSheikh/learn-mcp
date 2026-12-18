import { env } from "cloudflare:workers";
import { buildAuth } from "./build-auth";

/**
 * The Worker's one Better Auth instance, created once when the Worker starts.
 *
 * The bindings and secrets come from `env` in cloudflare:workers, which is available at
 * module level. The instance holds no per-request data: every user, session and client
 * lives in the D1 database, so any copy of the Worker can answer any request.
 */
export const auth = buildAuth({
	database: env.AUTH_DB,
	baseURL: env.BETTER_AUTH_URL,
	secret: env.BETTER_AUTH_SECRET,
});
