/**
 * What of a database error may go to the logs (book lesson 19.10: no rows in logs).
 *
 * A Postgres error can carry the data it tripped over: a unique violation's `detail` says
 * "Key (org_id, email)=(org_..., someone@example.com) already exists", and an "invalid input
 * syntax" message quotes the value. Logs are read by people who must not see one company's
 * rows (and are kept longer than anyone remembers), so only the error's shape is logged: its
 * kind, Postgres's SQLSTATE code and the constraint, table and routine it came from. That is
 * enough to find the bug; the values are not.
 */
export function safeError(error: unknown): Record<string, string> {
	if (!(error instanceof Error)) return { name: typeof error };
	const e = error as Error & Partial<Record<"code" | "constraint" | "table" | "column" | "routine" | "severity", string>>;
	const safe: Record<string, string> = { name: e.name };
	for (const key of ["code", "severity", "constraint", "table", "column", "routine"] as const) {
		if (typeof e[key] === "string") safe[key] = e[key];
	}
	// Errors that aren't from Postgres (a dropped socket, a timeout) have no code; their
	// message is ours or the runtime's, not data, so it is kept.
	if (!safe.code) safe.message = e.message;
	return safe;
}
