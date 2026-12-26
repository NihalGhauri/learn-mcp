import { describe, expect, it } from "vitest";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { createMcpServer } from "../src/index.ts";
import { getOrderFormOptions, type QueryableDbClient } from "../src/sales-queries.ts";
import type { TenantContext } from "../src/tenant.ts";
import { capOrdersPayload, WIDGET_URIS } from "../src/widgets.ts";

const TEST_CTX: TenantContext = {
	orgId: "org-test-a",
	userId: "user-test-a",
	role: "member",
	tier: "shared",
	databaseBinding: "HYPERDRIVE",
	clientId: "client-test",
	requestId: "req-test-1",
};

describe("MCP Apps ui:// widget resources", () => {
	it("registers all three self-contained React widgets with strict block-all CSP", async () => {
		const server = createMcpServer(TEST_CTX, "https://learn-mcp-step-10.example.workers.dev");
		const registry = (
			server as unknown as {
				_registeredResources?: Record<
					string,
					{
						name: string;
						metadata?: {
							mimeType?: string;
							_meta?: { ui?: { csp?: Record<string, Array<string>> } };
						};
						readCallback: (uri: URL) => Promise<{
							contents: Array<{
								uri: string;
								mimeType?: string;
								text?: string;
							}>;
						}>;
					}
				>;
			}
		)._registeredResources;

		expect(registry).toBeDefined();
		for (const uri of Object.values(WIDGET_URIS)) {
			const entry = registry?.[uri];
			expect(entry, `missing resource ${uri}`).toBeDefined();
			expect(entry?.metadata?.mimeType).toBe(RESOURCE_MIME_TYPE);
			expect(entry?.metadata?._meta?.ui?.csp).toEqual({
				connectDomains: [],
				resourceDomains: [],
				baseUriDomains: [],
			});

			const result = await entry!.readCallback(new URL(uri));
			expect(result.contents).toHaveLength(1);
			const html = result.contents[0]?.text ?? "";
			expect(result.contents[0]?.mimeType).toBe("text/html;profile=mcp-app");
			expect(html.toLowerCase()).toContain("<!doctype html>");
			expect(html).not.toMatch(/<script[^>]+src=["']https?:\/\//i);
			expect(html).not.toMatch(/<link[^>]+href=["']https?:\/\//i);
			expect(html).not.toMatch(/<script[^>]+src=["']\.\//i);
			expect(html).not.toMatch(/\bwindow\.openai\b/);
		}
	});

	it("links list_orders, get_sales_summary, and show_order_form to their ui:// widgets", () => {
		const server = createMcpServer(TEST_CTX, "https://learn-mcp-step-10.example.workers.dev");
		const tools = (
			server as unknown as {
				_registeredTools?: Record<
					string,
					{
						_meta?: { ui?: { resourceUri?: string } };
						description?: string;
						annotations?: { readOnlyHint?: boolean };
					}
				>;
			}
		)._registeredTools;

		expect(tools?.list_orders?._meta?.ui?.resourceUri).toBe(WIDGET_URIS.ordersTable);
		expect(tools?.list_orders?.description).toMatch(/OrdersTable/i);

		expect(tools?.get_sales_summary?._meta?.ui?.resourceUri).toBe(WIDGET_URIS.salesChart);
		expect(tools?.get_sales_summary?.description).toMatch(/SalesChart/i);

		expect(tools?.show_order_form?._meta?.ui?.resourceUri).toBe(WIDGET_URIS.orderForm);
		expect(tools?.show_order_form?.annotations?.readOnlyHint).toBe(true);
		expect(tools?.show_order_form?.description).toMatch(/OrderForm/i);

		// create_order stays headless and is called back by the OrderForm widget.
		expect(tools?.create_order).toBeDefined();
		expect(tools?.create_order?._meta?.ui?.resourceUri).toBeUndefined();
	});
});

describe("getOrderFormOptions", () => {
	it("scopes customer and product queries to orgId and flags truncation", async () => {
		const calls: Array<{ sql: string; params: Array<unknown> }> = [];
		const fakeClient: QueryableDbClient = {
			async query<T>(sql: string, values?: Array<unknown>) {
				calls.push({ sql, params: values ?? [] });
				if (sql.includes("FROM public.customers")) {
					return {
						rows: [
							{ customer_id: "C-1", name: "Alpha", city: "Lahore" },
							{ customer_id: "C-2", name: "Beta", city: "Karachi" },
							{ customer_id: "C-3", name: "Gamma", city: "Islamabad" },
						] as Array<T>,
					};
				}
				return {
					rows: [{ product_id: "P-1", sku: "SKU-1", name: "Box", catalog_price: "12.50" }] as Array<T>,
				};
			},
		};

		const res = await getOrderFormOptions(fakeClient, "org-tenant-a", {
			customers: 2,
			products: 5,
		});
		expect(calls).toHaveLength(2);
		expect(calls[0]?.params[0]).toBe("org-tenant-a");
		expect(calls[1]?.params[0]).toBe("org-tenant-a");
		expect(res.customers).toHaveLength(2);
		expect(res.products).toHaveLength(1);
		expect(res.truncated).toEqual({ customers: true, products: false });
	});
});

describe("capOrdersPayload", () => {
	it("returns normal pages unchanged", () => {
		const input = {
			items: [
				{
					order_id: "O-1",
					order_date: "2026-12-01",
					status: "paid",
					customer_id: "C-1",
					customer_name: "Acme",
					item_count: 2,
					order_total: "50.00",
				},
			],
			pageInfo: { limit: 20, hasMore: false, nextCursor: null },
			summary: { returnedCount: 1, pageTotalRevenue: "50.00" },
		};
		expect(capOrdersPayload(input, 10_000)).toEqual(input);
	});

	it("trims trailing rows and reports truncated count when over budget", () => {
		const input = {
			items: [
				{ order_id: "O-1", customer_name: "A".repeat(80), order_total: "10.00" },
				{ order_id: "O-2", customer_name: "B".repeat(80), order_total: "20.50" },
				{ order_id: "O-3", customer_name: "C".repeat(80), order_total: "30.00" },
			],
			pageInfo: { limit: 20, hasMore: false, nextCursor: "cur-1" },
			summary: { returnedCount: 3, pageTotalRevenue: "60.50" },
		};
		const capped = capOrdersPayload(input, 320);
		expect(capped.items.length).toBeLessThan(3);
		expect(capped.truncated).toBe(3 - capped.items.length);
		expect(capped.pageInfo.hasMore).toBe(true);
		expect(capped.summary.returnedCount).toBe(capped.items.length);
		expect(JSON.stringify(capped).length).toBeLessThanOrEqual(320);
	});
});
