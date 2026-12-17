/**
 * The ten business questions the server can answer, each a fixed SQL query written and
 * reviewed here. The model picks a question by name; it never sends SQL. That is the whole
 * safety model of answer_business_question: whatever the model asks for, only these ten
 * statements can ever run, and only with values bound as parameters ($1, $2), never pasted
 * into the SQL text.
 *
 * Every query filters on org_id = $1, the caller's company from the verified token, and
 * every join matches org_id too, so a question can only see one company's rows.
 * $2, where a query has it, is the row limit for ranked lists.
 */
export const QUESTION_IDS = [
	"monthly_revenue",
	"orders_per_month",
	"top_products",
	"best_customers",
	"revenue_by_category",
	"revenue_by_city",
	"average_order_value",
	"repeat_customers",
	"price_changes",
	"products_never_sold",
] as const;

export type QuestionId = (typeof QUESTION_IDS)[number];

export type Question = {
	/** One line for the model and the person: what the answer shows. */
	title: string;
	/** True when the query uses the limit ($2), so the answer is a ranked top-N list. */
	ranked: boolean;
	sql: string;
};

// Revenue is always quantity * unit_price from order_items: the price each line was SOLD
// at, not today's list price.
export const QUESTIONS: Record<QuestionId, Question> = {
	monthly_revenue: {
		title: "Revenue for each month, oldest first",
		ranked: false,
		sql: `
			select to_char(o.order_date, 'YYYY-MM') as month,
				sum(i.quantity * i.unit_price)::numeric(12, 2)::text as revenue
			from orders o
			join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
			where o.org_id = $1
			group by 1
			order by 1`,
	},
	orders_per_month: {
		title: "Number of orders placed each month, oldest first",
		ranked: false,
		sql: `
			select to_char(o.order_date, 'YYYY-MM') as month, count(*)::int as orders
			from orders o
			where o.org_id = $1
			group by 1
			order by 1`,
	},
	top_products: {
		title: "Best-selling products by revenue",
		ranked: true,
		sql: `
			select p.name as product, c.name as category,
				sum(i.quantity)::int as units_sold,
				sum(i.quantity * i.unit_price)::numeric(12, 2)::text as revenue
			from order_items i
			join products p on p.org_id = i.org_id and p.product_id = i.product_id
			join categories c on c.org_id = p.org_id and c.category_id = p.category_id
			where i.org_id = $1
			group by p.name, c.name
			order by sum(i.quantity * i.unit_price) desc, p.name
			limit $2`,
	},
	best_customers: {
		title: "Customers who spent the most",
		ranked: true,
		sql: `
			select cu.name as customer, cu.city,
				count(distinct o.order_id)::int as orders,
				sum(i.quantity * i.unit_price)::numeric(12, 2)::text as revenue
			from customers cu
			join orders o on o.org_id = cu.org_id and o.customer_id = cu.customer_id
			join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
			where cu.org_id = $1
			group by cu.customer_id, cu.name, cu.city
			order by sum(i.quantity * i.unit_price) desc, cu.name
			limit $2`,
	},
	revenue_by_category: {
		title: "Revenue for each product category, largest first",
		ranked: false,
		sql: `
			select c.name as category,
				sum(i.quantity * i.unit_price)::numeric(12, 2)::text as revenue
			from order_items i
			join products p on p.org_id = i.org_id and p.product_id = i.product_id
			join categories c on c.org_id = p.org_id and c.category_id = p.category_id
			where i.org_id = $1
			group by c.name
			order by sum(i.quantity * i.unit_price) desc, c.name`,
	},
	revenue_by_city: {
		title: "Revenue for each customer city, largest first",
		ranked: false,
		sql: `
			select cu.city,
				count(distinct cu.customer_id)::int as customers,
				sum(i.quantity * i.unit_price)::numeric(12, 2)::text as revenue
			from customers cu
			join orders o on o.org_id = cu.org_id and o.customer_id = cu.customer_id
			join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
			where cu.org_id = $1
			group by cu.city
			order by sum(i.quantity * i.unit_price) desc, cu.city`,
	},
	average_order_value: {
		title: "Number of orders, total revenue and the average order value",
		ranked: false,
		sql: `
			with totals as (
				select o.order_id, sum(i.quantity * i.unit_price) as total
				from orders o
				join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
				where o.org_id = $1
				group by o.order_id
			)
			select count(*)::int as orders,
				coalesce(sum(total), 0)::numeric(12, 2)::text as revenue,
				coalesce(avg(total), 0)::numeric(12, 2)::text as average_order_value
			from totals`,
	},
	repeat_customers: {
		title: "Customers who ordered more than once, most orders first",
		ranked: true,
		sql: `
			select cu.name as customer, count(*)::int as orders,
				min(o.order_date)::text as first_order, max(o.order_date)::text as last_order
			from customers cu
			join orders o on o.org_id = cu.org_id and o.customer_id = cu.customer_id
			where cu.org_id = $1
			group by cu.customer_id, cu.name
			having count(*) > 1
			order by count(*) desc, cu.name
			limit $2`,
	},
	price_changes: {
		title: "Products that were sold at more than one price, with today's list price",
		ranked: false,
		sql: `
			select p.name as product,
				min(i.unit_price)::text as lowest_price_sold,
				max(i.unit_price)::text as highest_price_sold,
				p.list_price::text as list_price_today
			from products p
			join order_items i on i.org_id = p.org_id and i.product_id = p.product_id
			where p.org_id = $1
			group by p.product_id, p.name, p.list_price
			having count(distinct i.unit_price) > 1
			order by p.name`,
	},
	products_never_sold: {
		title: "Products in the catalog that have never been sold",
		ranked: false,
		sql: `
			select p.name as product, c.name as category, p.list_price::text as list_price
			from products p
			join categories c on c.org_id = p.org_id and c.category_id = p.category_id
			where p.org_id = $1
				and not exists (
					select 1 from order_items i where i.org_id = p.org_id and i.product_id = p.product_id
				)
			order by p.name`,
	},
};
