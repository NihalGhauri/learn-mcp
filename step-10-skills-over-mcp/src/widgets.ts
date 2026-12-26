// Registers self-contained React MCP Apps widgets as `ui://` resources.
// HTML bundles are produced by `npm run build:widgets` into `dist-widgets/`
// and statically inlined into the Worker via Vite `?raw` imports (no runtime fs).

import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import orderFormHtml from "../dist-widgets/order-form.html?raw";
import ordersTableHtml from "../dist-widgets/orders-table.html?raw";
import salesChartHtml from "../dist-widgets/sales-chart.html?raw";

export const WIDGET_URIS = {
	ordersTable: "ui://stockroom/orders-table.html",
	salesChart: "ui://stockroom/sales-chart.html",
	orderForm: "ui://stockroom/order-form.html",
} as const;

// Stay well below claude.ai / Claude Desktop's ~150k character tool-result cap
// (see build-mcp-app references/payload-budgeting.md).
export const MAX_WIDGET_PAYLOAD_BYTES = 100_000;

export interface OrdersPayloadInput<T> {
	items: Array<T>;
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

/**
 * Cap an orders page result so serialized structuredContent never crosses the
 * host tool-result size limit. Trims trailing rows only when necessary and
 * preserves accurate returnedCount / pageTotalRevenue / hasMore / truncated.
 */
export function capOrdersPayload<T extends { order_total: string }>(
	payload: OrdersPayloadInput<T>,
	maxBytes = MAX_WIDGET_PAYLOAD_BYTES,
): OrdersPayloadInput<T> {
	const serializedLength = JSON.stringify(payload).length;
	if (serializedLength <= maxBytes || payload.items.length === 0) {
		return payload;
	}

	let kept = [...payload.items];
	let truncated = 0;
	while (kept.length > 0) {
		kept = kept.slice(0, kept.length - 1);
		truncated += 1;
		const total = kept.reduce((sum, row) => sum + (Number.parseFloat(row.order_total) || 0), 0);
		const candidate: OrdersPayloadInput<T> = {
			items: kept,
			pageInfo: {
				...payload.pageInfo,
				hasMore: true,
			},
			summary: {
				returnedCount: kept.length,
				pageTotalRevenue: total.toFixed(2),
			},
			truncated,
		};
		if (JSON.stringify(candidate).length <= maxBytes) {
			return candidate;
		}
	}

	return {
		items: [],
		pageInfo: {
			...payload.pageInfo,
			hasMore: true,
		},
		summary: {
			returnedCount: 0,
			pageTotalRevenue: "0.00",
		},
		truncated: payload.items.length,
	};
}

// Strictly block external origins: widgets are self-contained single-file HTML
// bundles and fetch all live data through host-mediated tool calls.
const STRICT_WIDGET_CSP = {
	connectDomains: [] as Array<string>,
	resourceDomains: [] as Array<string>,
	baseUriDomains: [] as Array<string>,
};

interface WidgetResourceSpec {
	name: string;
	uri: string;
	description: string;
	html: string;
}

const WIDGET_RESOURCES: ReadonlyArray<WidgetResourceSpec> = [
	{
		name: "Stockroom Orders Table",
		uri: WIDGET_URIS.ordersTable,
		description:
			"Interactive OrdersTable screen for browsing individual company orders with sortable columns, status badges, filter chips, Next page pagination, and row actions. Linked to list_orders.",
		html: ordersTableHtml,
	},
	{
		name: "Stockroom Sales Chart",
		uri: WIDGET_URIS.salesChart,
		description:
			"Interactive SalesChart screen visualizing aggregated revenue by month (columns), product (bars), or customer (bars) with selectable detail strips and a Chart/Table toggle. Linked to get_sales_summary.",
		html: salesChartHtml,
	},
	{
		name: "Stockroom Order Form",
		uri: WIDGET_URIS.orderForm,
		description:
			"Interactive OrderForm screen preloaded with the company's customers and products for creating a new order with live estimate preview and host-mediated create_order submission. Linked to show_order_form.",
		html: orderFormHtml,
	},
];

export function registerWidgetResources(server: McpServer): void {
	for (const widget of WIDGET_RESOURCES) {
		registerAppResource(
			server,
			widget.name,
			widget.uri,
			{
				description: widget.description,
				mimeType: RESOURCE_MIME_TYPE,
				_meta: {
					ui: {
						csp: STRICT_WIDGET_CSP,
					},
				},
			},
			async () => ({
				contents: [
					{
						uri: widget.uri,
						mimeType: RESOURCE_MIME_TYPE,
						text: widget.html,
						_meta: {
							ui: {
								csp: STRICT_WIDGET_CSP,
							},
						},
					},
				],
			}),
		);
	}
}
