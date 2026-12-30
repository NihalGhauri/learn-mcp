import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { extractStructuredData, formatCurrency } from "../shared/format.ts";
import "../shared/theme.css";
import type { SalesSummaryData, SummaryGroupBy } from "../shared/types.ts";
import { useMcpWidget } from "../shared/use-mcp-widget.ts";

interface ChartDatum {
	key: string;
	label: string;
	subLabel: string;
	amount: number;
	amountText: string;
	detail: string;
}

function isSalesSummaryData(value: unknown): value is SalesSummaryData {
	if (!value || typeof value !== "object") {
		return false;
	}
	const c = value as Record<string, unknown>;
	return (
		(c.groupBy === "month" || c.groupBy === "product" || c.groupBy === "customer") &&
		Array.isArray(c.rows) &&
		typeof c.totalRevenueShown === "string"
	);
}

function str(val: unknown): string {
	return val === null || val === undefined ? "" : String(val);
}

function toChartData(data: SalesSummaryData): Array<ChartDatum> {
	return data.rows.map((row, idx) => {
		if (data.groupBy === "month") {
			const month = str(row.month) || `Month ${idx + 1}`;
			const amountText = str(row.revenue) || "0";
			const orders = str(row.orders);
			const units = str(row.units_sold);
			return {
				key: `${month}-${idx}`,
				label: month,
				subLabel: `${orders} order(s)`,
				amount: Number.parseFloat(amountText) || 0,
				amountText,
				detail: `${orders} order(s) · ${units} unit(s)`,
			};
		}
		if (data.groupBy === "product") {
			const name = str(row.product_name) || str(row.sku) || `Product ${idx + 1}`;
			const sku = str(row.sku);
			const category = str(row.category);
			const amountText = str(row.revenue) || "0";
			const units = str(row.units_sold);
			return {
				key: `${sku}-${idx}`,
				label: name,
				subLabel: sku,
				amount: Number.parseFloat(amountText) || 0,
				amountText,
				detail: `${sku}${category ? ` · ${category}` : ""} · ${units} unit(s)`,
			};
		}
		const name = str(row.customer_name) || str(row.customer_id) || `Customer ${idx + 1}`;
		const customerId = str(row.customer_id);
		const city = str(row.city);
		const amountText = str(row.total_spend) || "0";
		const orders = str(row.orders);
		return {
			key: `${customerId}-${idx}`,
			label: name,
			subLabel: city,
			amount: Number.parseFloat(amountText) || 0,
			amountText,
			detail: `${customerId}${city ? ` · ${city}` : ""} · ${orders} order(s)`,
		};
	});
}

function groupHeading(groupBy: SummaryGroupBy): string {
	switch (groupBy) {
		case "month":
			return "Monthly Revenue";
		case "product":
			return "Revenue by Product";
		case "customer":
			return "Revenue by Customer";
	}
}

function shortCurrency(amount: number): string {
	if (amount >= 1_000_000) {
		return `$${(amount / 1_000_000).toFixed(1)}M`;
	}
	if (amount >= 10_000) {
		return `$${(amount / 1_000).toFixed(1)}k`;
	}
	return `$${Math.round(amount).toLocaleString("en-US")}`;
}

function SalesChartApp() {
	const { isConnected, error, toolResult, safeAreaInsets, isCancelled } =
		useMcpWidget("StockroomSalesChart");

	const [summary, setSummary] = useState<SalesSummaryData | null>(null);
	const [parseError, setParseError] = useState<string | null>(null);
	const [viewMode, setViewMode] = useState<"chart" | "table">("chart");
	const [selectedKey, setSelectedKey] = useState<string | null>(null);

	useEffect(() => {
		if (!toolResult) {
			return;
		}
		const parsed = extractStructuredData(toolResult, isSalesSummaryData);
		if (parsed.ok) {
			setSummary(parsed.data);
			setParseError(null);
			setSelectedKey(null);
		} else {
			setSummary(null);
			setParseError(parsed.error);
		}
	}, [toolResult]);

	const items = useMemo(() => (summary ? toChartData(summary) : []), [summary]);
	const maxAmount = useMemo(
		() => items.reduce((max, item) => (item.amount > max ? item.amount : max), 0),
		[items],
	);
	const totalAmount = useMemo(
		() => Number.parseFloat(summary?.totalRevenueShown ?? "0") || 0,
		[summary],
	);
	const selectedItem = items.find((item) => item.key === selectedKey) ?? null;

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
					<h1 className="widget-title">
						{summary ? groupHeading(summary.groupBy) : "Sales Summary"}
					</h1>
					{summary ? (
						<p className="widget-subtitle">
							{summary.dateFrom || summary.dateTo
								? `${summary.dateFrom ?? "Start"} to ${summary.dateTo ?? "Latest"}`
								: summary.description}
						</p>
					) : (
						!error &&
						!parseError &&
						!isCancelled && (
							<p className="widget-subtitle">
								{isConnected ? "Loading summary…" : "Connecting to host…"}
							</p>
						)
					)}
				</div>

				{summary && items.length > 0 && (
					<div style={{ display: "flex", alignItems: "center", gap: 10 }}>
						<div className="widget-stats" aria-live="polite">
							<span>
								Total{" "}
								<strong className="widget-stat-strong">
									{formatCurrency(summary.totalRevenueShown)}
								</strong>
							</span>
						</div>
						<div className="segmented" role="group" aria-label="Display mode">
							<button
								type="button"
								aria-pressed={viewMode === "chart"}
								onClick={() => setViewMode("chart")}
							>
								Chart
							</button>
							<button
								type="button"
								aria-pressed={viewMode === "table"}
								onClick={() => setViewMode("table")}
							>
								Table
							</button>
						</div>
					</div>
				)}
			</header>

			{error && (
				<div className="widget-error" role="alert">
					Could not connect to host: {error.message}
				</div>
			)}

			{isCancelled && !summary && (
				<p className="widget-body" role="status">
					Sales summary request was cancelled.
				</p>
			)}

			{parseError && (
				<div className="widget-error" role="alert">
					{parseError}
				</div>
			)}

			{summary && items.length === 0 && (
				<div className="widget-empty" role="status">
					No matching sales rows found for your company.
				</div>
			)}

			{summary && items.length > 0 && viewMode === "chart" && (
				<>
					{summary.groupBy === "month" ? (
						<div
							className="chart-columns"
							role="list"
							aria-label={`Bar chart of ${groupHeading(summary.groupBy)}`}
						>
							{items.map((item) => {
								const pct = maxAmount > 0 ? Math.max(0, (item.amount / maxAmount) * 100) : 0;
								const isSelected = selectedKey === item.key;
								return (
									<button
										key={item.key}
										type="button"
										className="chart-col"
										aria-pressed={isSelected}
										aria-label={`${item.label}: ${formatCurrency(item.amountText)}, ${item.detail}`}
										onClick={() => setSelectedKey(isSelected ? null : item.key)}
									>
										<span className="chart-col-val">{shortCurrency(item.amount)}</span>
										<div className="chart-col-track" aria-hidden="true">
											<div className="chart-col-bar" style={{ height: `${pct}%` }} />
										</div>
										<span className="chart-col-label">{item.label}</span>
									</button>
								);
							})}
						</div>
					) : (
						<div
							className="chart-list"
							role="list"
							aria-label={`Horizontal bar chart of ${groupHeading(summary.groupBy)}`}
						>
							{items.map((item) => {
								const pct = maxAmount > 0 ? Math.max(0, (item.amount / maxAmount) * 100) : 0;
								const isSelected = selectedKey === item.key;
								return (
									<button
										key={item.key}
										type="button"
										className="chart-row"
										aria-pressed={isSelected}
										aria-label={`${item.label}: ${formatCurrency(item.amountText)}, ${item.detail}`}
										onClick={() => setSelectedKey(isSelected ? null : item.key)}
									>
										<span className="chart-label" title={item.label}>
											{item.label}
										</span>
										<div className="chart-track" aria-hidden="true">
											<div className="chart-bar" style={{ width: `${pct}%` }} />
										</div>
										<span className="chart-value">{formatCurrency(item.amountText)}</span>
									</button>
								);
							})}
						</div>
					)}

					<div className="detail-strip" aria-live="polite">
						{selectedItem ? (
							<>
								<span>
									<strong>{selectedItem.label}</strong> — {selectedItem.detail}
								</span>
								<span>
									<strong>{formatCurrency(selectedItem.amountText)}</strong>
									{totalAmount > 0
										? ` (${((selectedItem.amount / totalAmount) * 100).toFixed(1)}% of shown total)`
										: ""}
								</span>
							</>
						) : (
							<span className="widget-subtitle">
								Select or press Enter on any bar to inspect details. Showing {summary.rowCount}{" "}
								{summary.rowCount === 1 ? "row" : "rows"}.
							</span>
						)}
					</div>
				</>
			)}

			{summary && items.length > 0 && viewMode === "table" && (
				<div className="table-scroll">
					<table className="data-table" style={{ minWidth: 380 }}>
						<thead>
							<tr>
								<th>
									{summary.groupBy === "month"
										? "Month"
										: summary.groupBy === "product"
											? "Product"
											: "Customer"}
								</th>
								<th>Details</th>
								<th className="num">Revenue</th>
								<th className="num">Share</th>
							</tr>
						</thead>
						<tbody>
							{items.map((item) => (
								<tr key={item.key}>
									<td>{item.label}</td>
									<td className="widget-subtitle">{item.detail}</td>
									<td className="num">{formatCurrency(item.amountText)}</td>
									<td className="num">
										{totalAmount > 0
											? `${((item.amount / totalAmount) * 100).toFixed(1)}%`
											: "—"}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</main>
	);
}

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<SalesChartApp />
	</StrictMode>,
);
