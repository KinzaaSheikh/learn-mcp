import { describe, expect, it } from "vitest";
import { withClient } from "../src/db/client";
import { safeError } from "../src/db/safe-error";
import { adminUrl } from "./helpers/db";

// Lesson 19.10: rows must not reach the logs. A real unique violation carries the duplicate
// key's values in its detail; what safeError keeps for the log must not.
describe("safeError", () => {
	it("keeps a Postgres error's shape and drops the values it carries", async () => {
		const secret = `secret-${Date.now()}@example.com`;
		const error = await withClient(adminUrl(), async (c) => {
			await c.query("begin");
			try {
				await c.query("insert into customers (org_id, name, email, city) values ('org_log_test', 'A', $1, 'X')", [secret]);
				await c.query("insert into customers (org_id, name, email, city) values ('org_log_test', 'B', $1, 'X')", [secret]);
				return null;
			} catch (e) {
				return e;
			} finally {
				await c.query("rollback");
			}
		});
		expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).toContain(secret);
		const logged = safeError(error);
		expect(logged).toMatchObject({ code: "23505", table: "customers" });
		expect(JSON.stringify(logged)).not.toContain(secret);
		expect(JSON.stringify(logged)).not.toContain("org_log_test");
	});

	it("keeps the message of an error that isn't from Postgres", () => {
		expect(safeError(new Error("socket closed"))).toEqual({ name: "Error", message: "socket closed" });
	});
});
