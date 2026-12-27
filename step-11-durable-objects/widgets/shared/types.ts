export type OrderStatus = "pending" | "paid" | "shipped" | "delivered" | "cancelled";

export interface OrderRow {
	order_id: string;
	order_date: string;
	status: OrderStatus;
	customer_id: string;
	customer_name: string;
	item_count: number;
	order_total: string;
}

export interface OrdersPageData {
	organizationId: string;
	items: Array<OrderRow>;
	pageInfo: {
		limit: number;
		hasMore: boolean;
		nextCursor: string | null;
	};
	summary: {
		returnedCount: number;
		pageTotalRevenue: string;
	};
	truncated?: number;
}

export type SummaryGroupBy = "month" | "product" | "customer";

export interface SalesSummaryData {
	organizationId: string;
	groupBy: SummaryGroupBy;
	description: string;
	dateFrom: string | null;
	dateTo: string | null;
	rowCount: number;
	totalRevenueShown: string;
	rows: Array<Record<string, unknown>>;
}

export interface OrderFormCustomer {
	customer_id: string;
	name: string;
	city: string;
}

export interface OrderFormProduct {
	product_id: string;
	sku: string;
	name: string;
	catalog_price: string;
}

export interface OrderFormOptionsData {
	organizationId: string;
	customers: Array<OrderFormCustomer>;
	products: Array<OrderFormProduct>;
	truncated: {
		customers: boolean;
		products: boolean;
	};
}

export interface CreatedOrderData {
	organizationId: string;
	order_id: string;
	customer_id: string;
	customer_name: string;
	order_date: string;
	status: "pending" | "paid";
	item_count: number;
	order_total: string;
	items: Array<{
		product_id: string;
		sku: string;
		product_name: string;
		quantity: number;
		unit_price: string;
		line_total: string;
		notes: string | null;
	}>;
}
