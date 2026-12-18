import { describe, expect, it } from "vitest";
import { openHandle, sealHandle } from "../src/tenant/handles";
import { tenantEnvelope, tenantKey, tenantObjectName } from "../src/tenant/keys";

// Unit tests for the tenant helpers: every shared name starts with the company, and a
// sealed handle opens only for the company, user and purpose it was made for.
const a = { orgId: "org-a", userId: "user-1", requestId: "req-1" };
const b = { orgId: "org-b", userId: "user-1", requestId: "req-2" };

describe("tenantKey", () => {
	it("puts the company first", () => {
		expect(tenantKey(a, "settings")).toBe("org:org-a:settings");
		expect(tenantKey(a, "cache", "orders", "page-2")).toBe("org:org-a:cache:orders:page-2");
	});

	it("gives two companies different keys for the same parts", () => {
		expect(tenantKey(a, "settings")).not.toBe(tenantKey(b, "settings"));
	});

	it("keeps a part that looks like another company inside this company", () => {
		// Even a hostile part can only add to the end of this company's prefix.
		expect(tenantKey(a, "org:org-b:settings").startsWith("org:org-a:")).toBe(true);
	});

	it("refuses a company ID that could forge the prefix, and a key with no parts", () => {
		expect(() => tenantKey({ orgId: "org-a:settings" }, "x")).toThrow();
		expect(() => tenantKey({ orgId: "" }, "x")).toThrow();
		expect(() => tenantKey(a)).toThrow();
		expect(() => tenantKey(a, "")).toThrow();
	});
});

describe("tenantObjectName", () => {
	it("names per-user state by company and user, and company-wide state by company alone", () => {
		expect(tenantObjectName(a)).toBe("org:org-a:user:user-1");
		expect(tenantObjectName(a, "company")).toBe("org:org-a");
	});

	it("gives the same user different objects in different companies", () => {
		expect(tenantObjectName(a)).not.toBe(tenantObjectName(b));
	});

	it("refuses IDs that could forge a name", () => {
		expect(() => tenantObjectName({ orgId: "org-a", userId: "user-1:x" })).toThrow();
		expect(() => tenantObjectName({ orgId: "org:a", userId: "user-1" }, "company")).toThrow();
	});
});

describe("tenantEnvelope", () => {
	it("carries company, user and request, and leaves the role out to be re-read later", () => {
		const envelope = tenantEnvelope({ ...a, role: "admin", tier: "shared" } as typeof a);
		expect(envelope).toEqual({ orgId: "org-a", userId: "user-1", requestId: "req-1" });
	});
});

describe("sealed handles", () => {
	it("open for the same company, user and purpose", async () => {
		const handle = await sealHandle(a, "list_orders.cursor", { id: 7 });
		expect(await openHandle(a, "list_orders.cursor", handle)).toEqual({ ok: true, data: { id: 7 } });
	});

	it("refuse another company, another user in the same company, and another purpose", async () => {
		const handle = await sealHandle(a, "list_orders.cursor", { id: 7 });
		expect(await openHandle(b, "list_orders.cursor", handle)).toEqual({ ok: false });
		expect(await openHandle({ orgId: "org-a", userId: "user-2" }, "list_orders.cursor", handle)).toEqual({ ok: false });
		expect(await openHandle(a, "some_other_tool.cursor", handle)).toEqual({ ok: false });
	});

	it("refuse a changed payload, a changed signature and garbage", async () => {
		const handle = await sealHandle(a, "p", { id: 7 });
		const [body, signature] = handle.split(".");
		const flip = (text: string) => (text[0] === "A" ? "B" : "A") + text.slice(1);
		expect(await openHandle(a, "p", `${flip(body!)}.${signature}`)).toEqual({ ok: false });
		expect(await openHandle(a, "p", `${body}.${flip(signature!)}`)).toEqual({ ok: false });
		expect(await openHandle(a, "p", "not-a-handle")).toEqual({ ok: false });
		expect(await openHandle(a, "p", `${handle}.extra`)).toEqual({ ok: false });
	});

	it("refuse a handle after it expires", async () => {
		const handle = await sealHandle(a, "p", { id: 7 }, Date.now() - 25 * 60 * 60 * 1000);
		expect(await openHandle(a, "p", handle)).toEqual({ ok: false });
	});
});
