import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { extractStructuredData, formatCurrency } from "../shared/format.ts";
import "../shared/theme.css";
import type { OrderRow, OrderStatus, OrdersPageData } from "../shared/types.ts";
import { useMcpWidget } from "../shared/use-mcp-widget.ts";

type SortKey = "order_date" | "order_id" | "customer_name" | "status" | "item_count" | "order_total";
type SortDir = "asc" | "desc";

const VALID_STATUSES = new Set<string>(["pending", "paid", "shipped", "delivered", "cancelled"]);

function isOrdersPageData(value: unknown): value is OrdersPageData {
	if (!value || typeof value !== "object") {
		return false;
	}
	const candidate = value as Record<string, unknown>;
	return (
		Array.isArray(candidate.items) &&
		typeof candidate.pageInfo === "object" &&
		candidate.pageInfo !== null &&
		typeof candidate.summary === "object" &&
		candidate.summary !== null
	);
}

function getStatusClass(status: OrderStatus | string): string {
	return VALID_STATUSES.has(status) ? `status-badge status-${status}` : "status-badge";
}

function buildFilterChips(toolInput: Record<string, unknown> | null): Array<string> {
	if (!toolInput) {
		return [];
	}
	const chips: Array<string> = [];
	if (typeof toolInput.status === "string" && toolInput.status) {
		chips.push(`Status: ${toolInput.status}`);
	}
	if (typeof toolInput.date_from === "string" || typeof toolInput.date_to === "string") {
		const from = typeof toolInput.date_from === "string" ? toolInput.date_from : "start";
		const to = typeof toolInput.date_to === "string" ? toolInput.date_to : "latest";
		chips.push(`Dates: ${from} to ${to}`);
	}
	if (typeof toolInput.customer_id === "string" && toolInput.customer_id) {
		chips.push(`Customer: ${toolInput.customer_id}`);
	}
	if (typeof toolInput.product_id === "string" && toolInput.product_id) {
		chips.push(`Product: ${toolInput.product_id}`);
	}
	return chips;
}

function buildNextPageArgs(
	toolInput: Record<string, unknown> | null,
	cursor: string,
): Record<string, unknown> {
	const args: Record<string, unknown> = { cursor };
	if (!toolInput) {
		return args;
	}
	for (const key of ["date_from", "date_to", "customer_id", "product_id", "status", "limit"]) {
		if (toolInput[key] !== undefined && toolInput[key] !== null) {
			args[key] = toolInput[key];
		}
	}
	return args;
}

function compareRows(a: OrderRow, b: OrderRow, key: SortKey, dir: SortDir): number {
	let cmp = 0;
	switch (key) {
		case "item_count":
			cmp = a.item_count - b.item_count;
			break;
		case "order_total":
			cmp = (Number.parseFloat(a.order_total) || 0) - (Number.parseFloat(b.order_total) || 0);
			break;
		default:
			cmp = String(a[key]).localeCompare(String(b[key]));
			break;
	}
	return dir === "asc" ? cmp : -cmp;
}

function OrdersTableApp() {
	const { app, isConnected, error, toolInput, toolResult, safeAreaInsets, isCancelled } =
		useMcpWidget("StockroomOrdersTable");

	const [pages, setPages] = useState<Array<OrdersPageData>>([]);
	const [pageIndex, setPageIndex] = useState(0);
	const [parseError, setParseError] = useState<string | null>(null);
	const [pagingError, setPagingError] = useState<string | null>(null);
	const [isPaging, setIsPaging] = useState(false);
	const [sortKey, setSortKey] = useState<SortKey>("order_date");
	const [sortDir, setSortDir] = useState<SortDir>("desc");

	// Reset local pagination stack whenever a fresh host tool result arrives.
	useEffect(() => {
		if (!toolResult) {
			return;
		}
		const parsed = extractStructuredData(toolResult, isOrdersPageData);
		if (parsed.ok) {
			setPages([parsed.data]);
			setPageIndex(0);
			setParseError(null);
			setPagingError(null);
		} else {
			setPages([]);
			setPageIndex(0);
			setParseError(parsed.error);
		}
	}, [toolResult]);

	const currentPage = pages[pageIndex] ?? null;
	const filterChips = useMemo(() => buildFilterChips(toolInput), [toolInput]);

	const sortedItems = useMemo(() => {
		if (!currentPage) {
			return [];
		}
		return [...currentPage.items].sort((a, b) => compareRows(a, b, sortKey, sortDir));
	}, [currentPage, sortKey, sortDir]);

	function toggleSort(nextKey: SortKey): void {
		if (sortKey === nextKey) {
			setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
			return;
		}
		setSortKey(nextKey);
		setSortDir(nextKey === "order_date" || nextKey === "order_total" ? "desc" : "asc");
	}

	function ariaSort(key: SortKey): "ascending" | "descending" | "none" {
		if (sortKey !== key) {
			return "none";
		}
		return sortDir === "asc" ? "ascending" : "descending";
	}

	function sortIndicator(key: SortKey): string {
		if (sortKey !== key) {
			return "";
		}
		return sortDir === "asc" ? "↑" : "↓";
	}

	async function handleNextPage(): Promise<void> {
		if (!app || !currentPage || isPaging) {
			return;
		}
		// Reuse an already-fetched next page if the user stepped back earlier.
		if (pageIndex + 1 < pages.length) {
			setPageIndex((i) => i + 1);
			setPagingError(null);
			return;
		}
		const cursor = currentPage.pageInfo.nextCursor;
		if (!cursor) {
			return;
		}
		setIsPaging(true);
		setPagingError(null);
		try {
			const res = await app.callServerTool({
				name: "list_orders",
				arguments: buildNextPageArgs(toolInput, cursor),
			});
			const parsed = extractStructuredData(res, isOrdersPageData);
			if (!parsed.ok) {
				setPagingError(parsed.error);
				return;
			}
			setPages((prev) => [...prev, parsed.data]);
			setPageIndex((prev) => prev + 1);
		} catch (err) {
			setPagingError(err instanceof Error ? err.message : "Could not load the next page.");
		} finally {
			setIsPaging(false);
		}
	}

	function handlePreviousPage(): void {
		if (pageIndex > 0) {
			setPageIndex((i) => i - 1);
			setPagingError(null);
		}
	}

	function handleAskAboutOrder(order: OrderRow): void {
		if (!app) {
			return;
		}
		void app.sendMessage({
			role: "user",
			content: [
				{
					type: "text",
					text: `Tell me more about order ${order.order_id} (${order.customer_name}, ${order.order_date}).`,
				},
			],
		});
	}

	const containerStyle = {
		paddingTop: Math.max(14, safeAreaInsets.top),
		paddingRight: Math.max(14, safeAreaInsets.right),
		paddingBottom: Math.max(14, safeAreaInsets.bottom),
		paddingLeft: Math.max(14, safeAreaInsets.left),
	};

	return (
		<main className="widget-shell" style={containerStyle}>
			<header className="widget-header">
				<div>
					<h1 className="widget-title">Orders</h1>
					{!currentPage && !error && !parseError && !isCancelled && (
						<p className="widget-subtitle">
							{isConnected ? "Loading orders…" : "Connecting to host…"}
						</p>
					)}
				</div>
				{currentPage && (
					<div className="widget-stats" aria-live="polite">
						<span>
							Page <strong className="widget-stat-strong">{pageIndex + 1}</strong>
						</span>
						<span>
							Showing <strong className="widget-stat-strong">{currentPage.summary.returnedCount}</strong>{" "}
							{currentPage.summary.returnedCount === 1 ? "order" : "orders"}
						</span>
						<span>
							Page total{" "}
							<strong className="widget-stat-strong">
								{formatCurrency(currentPage.summary.pageTotalRevenue)}
							</strong>
						</span>
					</div>
				)}
			</header>

			{filterChips.length > 0 && (
				<div className="widget-chips" aria-label="Active filters">
					{filterChips.map((chip) => (
						<span key={chip} className="widget-chip">
							{chip}
						</span>
					))}
				</div>
			)}

			{error && (
				<div className="widget-error" role="alert">
					Could not connect to host: {error.message}
				</div>
			)}

			{isCancelled && !currentPage && (
				<p className="widget-body" role="status">
					Order lookup was cancelled.
				</p>
			)}

			{parseError && (
				<div className="widget-error" role="alert">
					{parseError}
				</div>
			)}

			{currentPage && typeof currentPage.truncated === "number" && currentPage.truncated > 0 && (
				<p className="widget-note" role="status">
					{currentPage.truncated} row(s) were trimmed to stay within the chat payload limit. Use
					filters or Next page to view more orders.
				</p>
			)}

			{pagingError && (
				<div className="widget-error" role="alert">
					Pagination failed: {pagingError}
				</div>
			)}

			{currentPage && currentPage.items.length === 0 && (
				<div className="widget-empty" role="status">
					No matching orders found for your company.
				</div>
			)}

			{currentPage && currentPage.items.length > 0 && (
				<>
					<div className="table-scroll" aria-busy={isPaging}>
						<table className="data-table">
							<thead>
								<tr>
									<th aria-sort={ariaSort("order_id")}>
										<button
											type="button"
											className="sort-btn"
											onClick={() => toggleSort("order_id")}
										>
											Order ID <span aria-hidden="true">{sortIndicator("order_id")}</span>
										</button>
									</th>
									<th aria-sort={ariaSort("order_date")}>
										<button
											type="button"
											className="sort-btn"
											onClick={() => toggleSort("order_date")}
										>
											Date <span aria-hidden="true">{sortIndicator("order_date")}</span>
										</button>
									</th>
									<th aria-sort={ariaSort("customer_name")}>
										<button
											type="button"
											className="sort-btn"
											onClick={() => toggleSort("customer_name")}
										>
											Customer <span aria-hidden="true">{sortIndicator("customer_name")}</span>
										</button>
									</th>
									<th aria-sort={ariaSort("status")}>
										<button
											type="button"
											className="sort-btn"
											onClick={() => toggleSort("status")}
										>
											Status <span aria-hidden="true">{sortIndicator("status")}</span>
										</button>
									</th>
									<th className="num" aria-sort={ariaSort("item_count")}>
										<button
											type="button"
											className="sort-btn sort-btn--right"
											onClick={() => toggleSort("item_count")}
										>
											Units <span aria-hidden="true">{sortIndicator("item_count")}</span>
										</button>
									</th>
									<th className="num" aria-sort={ariaSort("order_total")}>
										<button
											type="button"
											className="sort-btn sort-btn--right"
											onClick={() => toggleSort("order_total")}
										>
											Total <span aria-hidden="true">{sortIndicator("order_total")}</span>
										</button>
									</th>
									<th>
										<span className="customer-sub">Action</span>
									</th>
								</tr>
							</thead>
							<tbody>
								{sortedItems.map((order) => (
									<tr key={order.order_id}>
										<td className="mono">{order.order_id}</td>
										<td style={{ whiteSpace: "nowrap" }}>{order.order_date}</td>
										<td>
											<span>{order.customer_name}</span>
											<span className="customer-sub mono">{order.customer_id}</span>
										</td>
										<td>
											<span className={getStatusClass(order.status)}>{order.status}</span>
										</td>
										<td className="num">{order.item_count}</td>
										<td className="num">{formatCurrency(order.order_total)}</td>
										<td>
											<button
												type="button"
												className="widget-btn widget-btn--sm"
												aria-label={`Ask about order ${order.order_id}`}
												onClick={() => handleAskAboutOrder(order)}
											>
												Ask
											</button>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>

					<footer className="widget-footer">
						<span>
							{currentPage.pageInfo.hasMore
								? "More orders available on the next page."
								: "End of results."}
						</span>
						<div className="pagination-controls">
							<button
								type="button"
								className="widget-btn"
								disabled={pageIndex === 0 || isPaging}
								onClick={handlePreviousPage}
							>
								Previous
							</button>
							<button
								type="button"
								className="widget-btn"
								disabled={
									isPaging || (!currentPage.pageInfo.hasMore && pageIndex + 1 >= pages.length)
								}
								onClick={() => void handleNextPage()}
							>
								{isPaging ? "Loading…" : "Next page"}
							</button>
						</div>
					</footer>
				</>
			)}
		</main>
	);
}

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<OrdersTableApp />
	</StrictMode>,
);
