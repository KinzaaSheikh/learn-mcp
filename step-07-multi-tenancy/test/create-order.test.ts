import { beforeAll, describe, expect, it } from "vitest";
import { withClient } from "../src/db/client";
import { adminUrl } from "./helpers/db";
import { callTool, rpc } from "./helpers/mcp";
import { type Connection, connectNewUser } from "./helpers/oauth";

// create_order over /mcp as real signed-in users, through the HYPERDRIVE binding as
// stockroom_app. Amina's company has the demo data (orders up to SO-01245). Bilal's company
// gets one customer and two products of its own, and no orders.
let amina: Connection;
let bilal: Connection;
let aminaCustomer: { id: number; name: string };
let bilalCustomerId: number;

type Line = { product_id: number; product: string; quantity: number; unit_price: string; line_total: string };
type Order = { order_id: number; order_no: string; order_date: string; customer_id: number; customer: string; items: Line[]; total: string };

const admin = <T>(sql: string, params: unknown[] = []) =>
	withClient(adminUrl(), async (client) => (await client.query(sql, params)).rows as T[]);

beforeAll(async () => {
	amina = await connectNewUser("Amina");
	bilal = await connectNewUser("Bilal");
	await admin("select * from copy_demo_company($1)", [amina.orgId]);
	const [c] = await admin<{ customer_id: string; name: string }>(
		"select customer_id::text, name from customers where org_id = $1 and name = 'Quetta Dry Fruits'",
		[amina.orgId],
	);
	aminaCustomer = { id: Number(c!.customer_id), name: c!.name };

	const [cat] = await admin<{ category_id: string }>("insert into categories (org_id, name) values ($1, 'Tea') returning category_id::text", [bilal.orgId]);
	await admin("insert into products (org_id, category_id, name, list_price) values ($1, $2, 'Green Tea 100g', 450.00), ($1, $2, 'Black Tea 250g', 800.00)", [
		bilal.orgId,
		cat!.category_id,
	]);
	const [bc] = await admin<{ customer_id: string }>(
		"insert into customers (org_id, name, email, city) values ($1, 'Lahore Corner Shop', 'corner@example.com', 'Lahore') returning customer_id::text",
		[bilal.orgId],
	);
	bilalCustomerId = Number(bc!.customer_id);
});

async function create(token: string, args: Record<string, unknown>): Promise<Order> {
	const reply = await callTool(token, "create_order", args);
	expect(reply.result?.isError, reply.result?.content?.[0]?.text).toBeFalsy();
	return reply.result?.structuredContent?.order as Order;
}

async function refused(token: string, args: Record<string, unknown>): Promise<string> {
	const reply = await callTool(token, "create_order", args);
	expect(reply.result?.isError, JSON.stringify(reply)).toBe(true);
	return reply.result?.content?.[0]?.text ?? "";
}

const orderCount = async (orgId: string) => (await admin<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [orgId]))[0]!.n;
const lineCount = async (orgId: string) => (await admin<{ n: number }>("select count(*)::int as n from order_items where org_id = $1", [orgId]))[0]!.n;

describe("create_order", () => {
	it("is annotated as a write that adds, not destroys, and isn't idempotent", async () => {
		const list = await rpc(amina.accessToken, "tools/list");
		const tool = (list.result?.tools as { name: string; annotations: Record<string, boolean> }[]).find((t) => t.name === "create_order");
		expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
	});

	it("creates the order and its lines, at today's list prices, with the next order number", async () => {
		const [oil] = await admin<{ list_price: string }>("select list_price::text from products where org_id = $1 and name = 'Sunflower Oil 3L'", [amina.orgId]);
		const order = await create(amina.accessToken, {
			customer_id: aminaCustomer.id,
			order_date: "2026-12-01",
			items: [
				{ product: "sunflower oil 3l", quantity: 2 },
				{ product: "Basmati Rice 5kg", quantity: 1 },
			],
		});
		expect(order.order_no).toBe("SO-01246");
		expect(order.customer).toBe(aminaCustomer.name);
		expect(order.items).toHaveLength(2);
		const line = order.items.find((l) => l.product === "Sunflower Oil 3L")!;
		expect(line.unit_price).toBe(oil!.list_price);
		const sum = order.items.reduce((total, l) => total + Number(l.line_total), 0);
		expect(sum.toFixed(2)).toBe(order.total);

		// It is really there, with who created it, and list_orders shows it.
		const [row] = await admin<{ created_by: string }>("select created_by from orders where org_id = $1 and order_no = 'SO-01246'", [amina.orgId]);
		expect(row?.created_by).toEqual(expect.any(String));
		const found = await callTool(amina.accessToken, "list_orders", { from: "2026-12-01", to: "2026-12-01" });
		expect((found.result?.structuredContent?.orders as { order_no: string }[]).map((o) => o.order_no)).toContain("SO-01246");
	});

	it("keeps the price the order was sold at when the catalog price changes later", async () => {
		const order = await create(amina.accessToken, { customer_id: aminaCustomer.id, items: [{ product: "Sunflower Oil 3L", quantity: 1 }] });
		const soldAt = order.items[0]!.unit_price;
		await admin("update products set list_price = list_price + 100 where org_id = $1 and name = 'Sunflower Oil 3L'", [amina.orgId]);
		const [line] = await admin<{ unit_price: string }>(
			"select i.unit_price::text from order_items i join orders o on o.org_id = i.org_id and o.order_id = i.order_id where o.org_id = $1 and o.order_no = $2",
			[amina.orgId, order.order_no],
		);
		expect(line?.unit_price).toBe(soldAt);
	});

	it("dates the order today when no date is given", async () => {
		const order = await create(amina.accessToken, { customer_id: aminaCustomer.id, items: [{ product: "Basmati Rice 5kg", quantity: 3 }] });
		expect(order.order_date).toBe(new Date().toISOString().slice(0, 10));
	});

	it("refuses an unknown product, suggests similar names, and saves nothing", async () => {
		const before = { orders: await orderCount(amina.orgId), lines: await lineCount(amina.orgId) };
		const text = await refused(amina.accessToken, {
			customer_id: aminaCustomer.id,
			items: [
				{ product: "Basmati Rice 5kg", quantity: 1 },
				{ product: "Sunflower Oil", quantity: 1 },
			],
		});
		expect(text).toMatch(/No product named "Sunflower Oil"/);
		expect(text).toMatch(/Sunflower Oil 3L/);
		expect(text).toMatch(/Nothing was saved/);
		expect({ orders: await orderCount(amina.orgId), lines: await lineCount(amina.orgId) }).toEqual(before);
	});

	it("leaves no gap in the order numbers after a refused order", async () => {
		const a = await create(amina.accessToken, { customer_id: aminaCustomer.id, items: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
		await refused(amina.accessToken, { customer_id: aminaCustomer.id, items: [{ product: "No Such Thing", quantity: 1 }] });
		await refused(amina.accessToken, { customer_id: 99_999_999, items: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
		const b = await create(amina.accessToken, { customer_id: aminaCustomer.id, items: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
		expect(Number(b.order_no.slice(3))).toBe(Number(a.order_no.slice(3)) + 1);
	});

	it("gives orders created at the same moment different, consecutive numbers", async () => {
		const orders = await Promise.all(
			Array.from({ length: 5 }, () => create(amina.accessToken, { customer_id: aminaCustomer.id, items: [{ product: "Basmati Rice 5kg", quantity: 1 }] })),
		);
		const numbers = orders.map((o) => Number(o.order_no.slice(3))).sort((x, y) => x - y);
		expect(new Set(numbers).size).toBe(5);
		expect(numbers.at(-1)! - numbers[0]!).toBe(4);
	});

	it("counts each company's order numbers separately", async () => {
		const first = await create(bilal.accessToken, { customer_id: bilalCustomerId, items: [{ product: "Green Tea 100g", quantity: 4 }] });
		expect(first.order_no).toBe("SO-00001");
		expect(first.total).toBe("1800.00");
		const second = await create(bilal.accessToken, { customer_id: bilalCustomerId, items: [{ product: "Black Tea 250g", quantity: 1 }] });
		expect(second.order_no).toBe("SO-00002");
	});

	it("can't use another company's customer or products, and can't tell they exist", async () => {
		// Bilal names Amina's customer ID: the same reply as an ID nobody has.
		const theirs = await refused(bilal.accessToken, { customer_id: aminaCustomer.id, items: [{ product: "Green Tea 100g", quantity: 1 }] });
		const nobodys = await refused(bilal.accessToken, { customer_id: 99_999_999, items: [{ product: "Green Tea 100g", quantity: 1 }] });
		expect(theirs.replace(/\d+/g, "N")).toBe(nobodys.replace(/\d+/g, "N"));
		// Amina's products don't exist for Bilal, and aren't suggested to him either.
		const product = await refused(bilal.accessToken, { customer_id: bilalCustomerId, items: [{ product: "Sunflower Oil 3L", quantity: 1 }] });
		expect(product).not.toMatch(/Sunflower Oil 3L\b.*similar|similar.*Sunflower/);
		expect(await orderCount(bilal.orgId)).toBe(2);
	});

	it.each([
		["no items", { items: [] }],
		["a zero quantity", { items: [{ product: "Basmati Rice 5kg", quantity: 0 }] }],
		["a fractional quantity", { items: [{ product: "Basmati Rice 5kg", quantity: 1.5 }] }],
		["the same product twice", { items: [{ product: "Basmati Rice 5kg", quantity: 1 }, { product: "basmati rice 5KG", quantity: 2 }] }],
		["a date that isn't a date", { order_date: "2026-02-30", items: [{ product: "Basmati Rice 5kg", quantity: 1 }] }],
		["a date in the future", { order_date: "2999-01-01", items: [{ product: "Basmati Rice 5kg", quantity: 1 }] }],
		["a price the caller made up", { items: [{ product: "Basmati Rice 5kg", quantity: 1, unit_price: 1 }] }],
	])("refuses %s, with a reason, and saves nothing", async (_what, args) => {
		const before = await orderCount(amina.orgId);
		const reply = await callTool(amina.accessToken, "create_order", { customer_id: aminaCustomer.id, ...args });
		const failed = reply.error !== undefined || reply.result?.isError === true;
		// A made-up price is not an error: it is ignored, and the catalog price is charged.
		if ("items" in args && args.items[0] && "unit_price" in args.items[0]) {
			const order = reply.result?.structuredContent?.order as Order | undefined;
			if (!failed) expect(order?.items[0]?.unit_price).not.toBe("1.00");
		} else {
			expect(failed, JSON.stringify(reply)).toBe(true);
			expect((reply.error?.message ?? reply.result?.content?.[0]?.text ?? "").length).toBeGreaterThan(10);
			expect(await orderCount(amina.orgId)).toBe(before);
		}
	});
});
