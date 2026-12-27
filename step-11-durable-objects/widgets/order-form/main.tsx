import { type FormEvent, StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { extractStructuredData, formatCurrency } from "../shared/format.ts";
import "../shared/theme.css";
import type { CreatedOrderData, OrderFormOptionsData } from "../shared/types.ts";
import { useMcpWidget } from "../shared/use-mcp-widget.ts";

interface DraftLine {
	id: number;
	productId: string;
	quantity: string;
	notes: string;
}

function isOrderFormOptions(value: unknown): value is OrderFormOptionsData {
	if (!value || typeof value !== "object") {
		return false;
	}
	const c = value as Record<string, unknown>;
	return Array.isArray(c.customers) && Array.isArray(c.products);
}

function isCreatedOrder(value: unknown): value is CreatedOrderData {
	if (!value || typeof value !== "object") {
		return false;
	}
	const c = value as Record<string, unknown>;
	return typeof c.order_id === "string" && typeof c.order_total === "string" && Array.isArray(c.items);
}

function todayUtcIso(): string {
	return new Date().toISOString().slice(0, 10);
}

function OrderFormApp() {
	const { app, isConnected, error, toolResult, safeAreaInsets, isCancelled } =
		useMcpWidget("StockroomOrderForm");

	const [options, setOptions] = useState<OrderFormOptionsData | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);

	const [customerId, setCustomerId] = useState("");
	const [orderDate, setOrderDate] = useState(todayUtcIso);
	const [status, setStatus] = useState<"pending" | "paid">("pending");
	const [nextLineId, setNextLineId] = useState(2);
	const [lines, setLines] = useState<Array<DraftLine>>([
		{ id: 1, productId: "", quantity: "1", notes: "" },
	]);

	const [submitError, setSubmitError] = useState<string | null>(null);
	const [isSubmitting, setIsSubmitting] = useState(false);
	const [createdOrder, setCreatedOrder] = useState<CreatedOrderData | null>(null);

	useEffect(() => {
		if (!toolResult) {
			return;
		}
		const parsed = extractStructuredData(toolResult, isOrderFormOptions);
		if (parsed.ok) {
			setOptions(parsed.data);
			setLoadError(null);
			setCustomerId(parsed.data.customers[0]?.customer_id ?? "");
			setLines([
				{
					id: 1,
					productId: parsed.data.products[0]?.product_id ?? "",
					quantity: "1",
					notes: "",
				},
			]);
			setNextLineId(2);
			setCreatedOrder(null);
			setSubmitError(null);
		} else {
			setOptions(null);
			setLoadError(parsed.error);
		}
	}, [toolResult]);

	const productMap = useMemo(() => {
		const map = new Map<string, { sku: string; name: string; price: number }>();
		for (const p of options?.products ?? []) {
			map.set(p.product_id, {
				sku: p.sku,
				name: p.name,
				price: Number.parseFloat(p.catalog_price) || 0,
			});
		}
		return map;
	}, [options]);

	const previewTotal = useMemo(() => {
		let sum = 0;
		for (const line of lines) {
			const product = productMap.get(line.productId);
			const qty = Number.parseInt(line.quantity, 10);
			if (product && Number.isFinite(qty) && qty > 0) {
				sum += product.price * qty;
			}
		}
		return sum;
	}, [lines, productMap]);

	function updateLine(id: number, patch: Partial<Omit<DraftLine, "id">>): void {
		setLines((prev) => prev.map((line) => (line.id === id ? { ...line, ...patch } : line)));
		setSubmitError(null);
	}

	function addLine(): void {
		if (lines.length >= 50) {
			return;
		}
		const used = new Set(lines.map((l) => l.productId));
		const unused = options?.products.find((p) => !used.has(p.product_id));
		setLines((prev) => [
			...prev,
			{ id: nextLineId, productId: unused?.product_id ?? "", quantity: "1", notes: "" },
		]);
		setNextLineId((n) => n + 1);
		setSubmitError(null);
	}

	function removeLine(id: number): void {
		if (lines.length <= 1) {
			return;
		}
		setLines((prev) => prev.filter((line) => line.id !== id));
		setSubmitError(null);
	}

	function resetForm(): void {
		setCreatedOrder(null);
		setSubmitError(null);
		setOrderDate(todayUtcIso());
		setStatus("pending");
		setLines([
			{
				id: nextLineId,
				productId: options?.products[0]?.product_id ?? "",
				quantity: "1",
				notes: "",
			},
		]);
		setNextLineId((n) => n + 1);
	}

	function handleViewOrders(): void {
		if (!app) {
			return;
		}
		void app.sendMessage({
			role: "user",
			content: [
				{
					type: "text",
					text: createdOrder
						? `Show my recent orders including ${createdOrder.order_id}.`
						: "Show my recent orders.",
				},
			],
		});
	}

	async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
		event.preventDefault();
		if (!app || isSubmitting || createdOrder) {
			return;
		}

		if (!customerId.trim()) {
			setSubmitError("Select a customer before submitting.");
			return;
		}
		if (!/^\d{4}-\d{2}-\d{2}$/.test(orderDate)) {
			setSubmitError("Enter a valid order date (YYYY-MM-DD).");
			return;
		}

		const seenProducts = new Set<string>();
		const preparedItems: Array<{ product_id: string; quantity: number; notes?: string }> = [];
		for (const line of lines) {
			if (!line.productId.trim()) {
				setSubmitError("Choose a product for every line item.");
				return;
			}
			if (seenProducts.has(line.productId)) {
				setSubmitError(
					`Duplicate product (${line.productId}). Combine quantities into one line item.`,
				);
				return;
			}
			seenProducts.add(line.productId);

			const qty = Number(line.quantity);
			if (!Number.isInteger(qty) || qty < 1 || qty > 10000) {
				setSubmitError("Quantity must be a whole number between 1 and 10,000.");
				return;
			}

			const trimmedNote = line.notes.trim();
			preparedItems.push({
				product_id: line.productId,
				quantity: qty,
				...(trimmedNote ? { notes: trimmedNote } : {}),
			});
		}

		setIsSubmitting(true);
		setSubmitError(null);
		try {
			// Call `create_order` back through the MCP host. The host attaches the
			// signed-in user's OAuth token, and the server re-checks company access,
			// role, product catalog prices, and writes in one atomic transaction.
			const res = await app.callServerTool({
				name: "create_order",
				arguments: {
					customer_id: customerId,
					order_date: orderDate,
					status,
					items: preparedItems,
				},
			});

			const parsed = extractStructuredData(res, isCreatedOrder);
			if (!parsed.ok) {
				setSubmitError(parsed.error);
				return;
			}
			setCreatedOrder(parsed.data);
		} catch (err) {
			setSubmitError(err instanceof Error ? err.message : "Could not submit order.");
		} finally {
			setIsSubmitting(false);
		}
	}

	const containerStyle = {
		paddingTop: Math.max(14, safeAreaInsets.top),
		paddingRight: Math.max(14, safeAreaInsets.right),
		paddingBottom: Math.max(14, safeAreaInsets.bottom),
		paddingLeft: Math.max(14, safeAreaInsets.left),
	};

	const hasNoOptions =
		options !== null && (options.customers.length === 0 || options.products.length === 0);

	return (
		<main className="widget-shell" style={containerStyle}>
			<header className="widget-header">
				<div>
					<h1 className="widget-title">New Sales Order</h1>
					<p className="widget-subtitle">
						{createdOrder
							? "Submitted through the host to create_order."
							: options
								? "Prices shown are estimates; the server always locks authoritative catalog prices."
								: error || loadError || isCancelled
									? ""
									: isConnected
										? "Loading customers and products…"
										: "Connecting to host…"}
					</p>
				</div>
			</header>

			{error && (
				<div className="widget-error" role="alert">
					Could not connect to host: {error.message}
				</div>
			)}

			{isCancelled && !options && (
				<p className="widget-body" role="status">
					Order form request was cancelled.
				</p>
			)}

			{loadError && (
				<div className="widget-error" role="alert">
					{loadError}
				</div>
			)}

			{options && (options.truncated.customers || options.truncated.products) && (
				<p className="widget-note" role="status">
					Showing the first {options.customers.length} customer(s) and {options.products.length}{" "}
					product(s) to keep the payload compact.
				</p>
			)}

			{hasNoOptions && (
				<div className="widget-empty" role="status">
					Your company needs at least one customer and one product before creating an order.
				</div>
			)}

			{createdOrder && (
				<section className="success-card" aria-live="polite">
					<h2>Order {createdOrder.order_id} created</h2>
					<p style={{ margin: 0 }}>
						{createdOrder.customer_name} ({createdOrder.customer_id}) · {createdOrder.order_date} ·{" "}
						<strong style={{ textTransform: "capitalize" }}>{createdOrder.status}</strong>
					</p>
					<ul className="success-list">
						{createdOrder.items.map((item) => (
							<li key={item.product_id}>
								{item.sku} ({item.product_name}) × {item.quantity} @{" "}
								{formatCurrency(item.unit_price)} = {formatCurrency(item.line_total)}
							</li>
						))}
					</ul>
					<p style={{ margin: "0 0 10px", fontWeight: 600 }}>
						Server total: {formatCurrency(createdOrder.order_total)} ({createdOrder.item_count}{" "}
						unit(s))
					</p>
					<div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
						<button type="button" className="widget-btn" onClick={handleViewOrders}>
							View orders
						</button>
						<button type="button" className="widget-btn" onClick={resetForm}>
							Create another order
						</button>
					</div>
				</section>
			)}

			{options && !hasNoOptions && !createdOrder && (
				<form className="order-form" onSubmit={(e) => void handleSubmit(e)}>
					<div className="form-grid">
						<div className="field">
							<label htmlFor="order-customer">Customer</label>
							<select
								id="order-customer"
								value={customerId}
								onChange={(e) => setCustomerId(e.target.value)}
								required
							>
								{options.customers.map((c) => (
									<option key={c.customer_id} value={c.customer_id}>
										{c.name} — {c.city} ({c.customer_id})
									</option>
								))}
							</select>
						</div>
						<div className="field">
							<label htmlFor="order-date">Order date</label>
							<input
								id="order-date"
								type="date"
								value={orderDate}
								onChange={(e) => setOrderDate(e.target.value)}
								required
							/>
						</div>
						<div className="field">
							<label htmlFor="order-status">Initial status</label>
							<select
								id="order-status"
								value={status}
								onChange={(e) => setStatus(e.target.value as "pending" | "paid")}
							>
								<option value="pending">Pending</option>
								<option value="paid">Paid</option>
							</select>
						</div>
					</div>

					<div className="line-items">
						<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
							<strong style={{ fontSize: 12, color: "var(--ink-secondary)" }}>Line items</strong>
							<button
								type="button"
								className="widget-btn widget-btn--sm"
								disabled={lines.length >= 50 || isSubmitting}
								onClick={addLine}
							>
								+ Add item
							</button>
						</div>

						{lines.map((line, index) => (
							<div key={line.id} className="line-item-row">
								<div className="field">
									<label htmlFor={`prod-${line.id}`}>Product {index + 1}</label>
									<select
										id={`prod-${line.id}`}
										value={line.productId}
										onChange={(e) => updateLine(line.id, { productId: e.target.value })}
										required
									>
										<option value="">Choose a product…</option>
										{options.products.map((p) => (
											<option key={p.product_id} value={p.product_id}>
												{p.name} ({p.sku}) — {formatCurrency(p.catalog_price)}
											</option>
										))}
									</select>
								</div>
								<div className="field">
									<label htmlFor={`qty-${line.id}`}>Qty</label>
									<input
										id={`qty-${line.id}`}
										type="number"
										min={1}
										max={10000}
										step={1}
										value={line.quantity}
										onChange={(e) => updateLine(line.id, { quantity: e.target.value })}
										required
									/>
								</div>
								<div className="field">
									<label htmlFor={`note-${line.id}`}>Note (optional)</label>
									<input
										id={`note-${line.id}`}
										type="text"
										maxLength={500}
										placeholder="Line note"
										value={line.notes}
										onChange={(e) => updateLine(line.id, { notes: e.target.value })}
									/>
								</div>
								<button
									type="button"
									className="widget-btn widget-btn--danger widget-btn--sm"
									disabled={lines.length <= 1 || isSubmitting}
									aria-label={`Remove line item ${index + 1}`}
									onClick={() => removeLine(line.id)}
								>
									Remove
								</button>
							</div>
						))}
					</div>

					{submitError && (
						<div className="widget-error" role="alert">
							{submitError}
						</div>
					)}

					<div className="form-actions">
						<span className="widget-stats" aria-live="polite">
							Estimated total:{" "}
							<strong className="widget-stat-strong">{formatCurrency(previewTotal)}</strong>
						</span>
						<button
							type="submit"
							className="widget-btn widget-btn--primary"
							disabled={isSubmitting || !app}
						>
							{isSubmitting ? "Submitting…" : "Create order"}
						</button>
					</div>
				</form>
			)}
		</main>
	);
}

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<OrderFormApp />
	</StrictMode>,
);
