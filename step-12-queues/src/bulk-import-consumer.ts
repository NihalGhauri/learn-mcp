// Queue & dead-letter queue consumers for bulk order imports.
// Step 12: Background Work with Queues.
//
// Core safety invariants:
//   1. Validate every queue message with OrderImportQueueMessageSchema before use.
//   2. Company (orgId) and starter (userId) come strictly from the message's Step 7
//      TenantEnvelope — never from CSV fields.
//   3. Re-check live membership and role in D1 right before writing. If the user was
//      removed or demoted since enqueueing, stop the import, mark it `refused` with
//      a reason, write zero orders, and acknowledge the message.
//   4. Verify the import row belongs to tenant.orgId and was started by tenant.userId
//      inside `withTenantDb` (forced RLS via the Step 7 tenant router).
//   5. Use deterministic `order_id` + `(org_id, import_id, import_row_number)` and
//      `ON CONFLICT DO NOTHING` so at-least-once retries never create duplicate orders
//      or double-count progress.
//   6. Acknowledge per message: non-retryable errors (bad row data, FK violations,
//      refused auth, corrupt message) record an error and `ack()`; transient infra
//      errors (connection loss, deadlock, timeout) call `retry({ delaySeconds })`.
//   7. Consume the DLQ too: messages that ran out of retries record per-row errors
//      and recompute status so the import finishes instead of waiting forever.

import {
	canImportOrders,
	MAX_ERROR_SNIPPET_LENGTH,
	OrderImportQueueMessageSchema,
	sanitizeCsvText,
	type OrderImportQueueMessage,
	type RawImportRow,
} from "./bulk-import.ts";
import { ORDER_STATUSES, type OrderStatus } from "./sales-queries.ts";
import {
	resolveCompanyDbContext,
	resolveTenantContext,
	type TenantContext,
} from "./tenant.ts";
import {
	TenantDatabaseConfigError,
	type TenantDatabaseBindings,
	withTenantDb,
} from "./tenant-router.ts";

export const ORDER_IMPORTS_QUEUE_NAME = "learn-mcp-step-12-order-imports";
export const ORDER_IMPORTS_DLQ_NAME = "learn-mcp-step-12-order-imports-dlq";
export const CONSUMER_RETRY_DELAY_SECONDS = 30;
export const DLQ_RETRY_DELAY_SECONDS = 60;
export const MAX_IMPORT_ERROR_REASON_LENGTH = 500;
export const MAX_IMPORT_RAW_PREVIEW_LENGTH = 500;
export const DLQ_EXHAUSTED_REASON =
	"Exceeded maximum delivery retries (moved to dead-letter queue).";

const ORDER_STATUS_SET = new Set<string>(ORDER_STATUSES);
const QUANTITY_RE = /^\d+$/;
const PRICE_RE = /^\d+(\.\d{1,2})?$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_IMPORT_QUANTITY = 10_000;
const MAX_IMPORT_UNIT_PRICE = 99_999_999.99;

// Postgres SQLSTATE codes caused by bad row data (retrying the same row will never fix these).
const NON_RETRYABLE_PG_CODES = new Set<string>([
	"22001", // string_data_right_truncation
	"22003", // numeric_value_out_of_range
	"22007", // invalid_datetime_format
	"22008", // datetime_field_overflow
	"22P02", // invalid_text_representation
	"23502", // not_null_violation
	"23503", // foreign_key_violation (unknown customer_id / product_id)
	"23514", // check_violation
]);

// Minimal surface used by the consumer (matches Cloudflare's Message<T>).
export interface QueueMessageLike<T = unknown> {
	readonly id: string;
	readonly body: T;
	readonly attempts?: number;
	ack(): void;
	retry(options?: { delaySeconds?: number }): void;
}

export interface QueueBatchLike<T = unknown> {
	readonly queue: string;
	readonly messages: ReadonlyArray<QueueMessageLike<T>>;
}

export interface ConsumerQueryResult {
	rows: Array<Record<string, unknown>>;
	rowCount?: number | null;
}

export interface ConsumerDbClient {
	query(sql: string, params?: Array<unknown>): Promise<ConsumerQueryResult>;
}

export type TenantDbScope = Pick<TenantContext, "orgId" | "tier" | "databaseBinding">;

export type ConsumerWithTenantDb = <T>(
	scope: TenantDbScope,
	fn: (client: ConsumerDbClient) => Promise<T>,
) => Promise<T>;

export type ConsumerAuthorityCheck =
	| { ok: true; ctx: TenantContext }
	| { ok: false; scope: TenantDbScope | null; reason: string };

export interface OrderImportConsumerDeps {
	authDb: D1Database;
	dbBindings: TenantDatabaseBindings;
	checkAuthority?: (tenant: OrderImportQueueMessage["tenant"]) => Promise<ConsumerAuthorityCheck>;
	lookupCompanyScope?: (orgId: string) => Promise<TenantDbScope | null>;
	runWithTenantDb?: ConsumerWithTenantDb;
	logger?: Pick<Console, "log" | "warn" | "error">;
}

export interface ValidatedImportRow {
	rowNumber: number;
	customer_id: string;
	product_id: string;
	quantity: number;
	unit_price: string;
	order_date: string;
	status: OrderStatus;
	notes: string | null;
}

export type RowValidationResult =
	| { ok: true; value: ValidatedImportRow }
	| { ok: false; reason: string };

export interface ImportBatchStats {
	acked: number;
	retried: number;
	inserted: number;
	duplicatesSkipped: number;
	failedRows: number;
	refused: number;
}

/**
 * Deterministic order ID for an imported CSV row. Combined with the partial unique
 * index on `(org_id, import_id, import_row_number)`, retries never create duplicates.
 */
export function buildImportedOrderId(importId: string, rowNumber: number): string {
	return `${importId}-R${rowNumber}`;
}

function isRealIsoDate(value: string): boolean {
	if (!ISO_DATE_RE.test(value)) {
		return false;
	}
	const [year, month, day] = value.split("-").map(Number);
	const parsed = new Date(Date.UTC(year, month - 1, day));
	return (
		parsed.getUTCFullYear() === year &&
		parsed.getUTCMonth() === month - 1 &&
		parsed.getUTCDate() === day
	);
}

function clipText(value: string, maxLen: number): string {
	return sanitizeCsvText(value, maxLen);
}

function formatRawPreview(row: RawImportRow): string {
	if (row.rawPreview) {
		return sanitizeCsvText(row.rawPreview, MAX_IMPORT_RAW_PREVIEW_LENGTH);
	}
	const raw = [
		row.customer_id,
		row.product_id,
		row.quantity,
		row.unit_price,
		row.order_date,
		row.status,
	].join(",");
	return sanitizeCsvText(raw, MAX_IMPORT_RAW_PREVIEW_LENGTH);
}

/**
 * Validate a single CSV row inside the consumer so invalid values record a clear
 * per-row error without discarding valid rows in the same batch.
 */
export function validateImportRow(row: RawImportRow): RowValidationResult {
	if (row.parseError) {
		return { ok: false, reason: sanitizeCsvText(row.parseError, MAX_IMPORT_ERROR_REASON_LENGTH) };
	}

	const customerId = row.customer_id.trim();
	if (!customerId || customerId.length > 100) {
		return { ok: false, reason: "customer_id is required and must be 1 to 100 characters." };
	}

	const productId = row.product_id.trim();
	if (!productId || productId.length > 100) {
		return { ok: false, reason: "product_id is required and must be 1 to 100 characters." };
	}

	const qtyText = row.quantity.trim();
	if (!QUANTITY_RE.test(qtyText)) {
		const safeQty = sanitizeCsvText(qtyText, MAX_ERROR_SNIPPET_LENGTH);
		return {
			ok: false,
			reason: `Invalid quantity "${safeQty}". Expected a whole number from 1 to ${MAX_IMPORT_QUANTITY}.`,
		};
	}
	const quantity = Number.parseInt(qtyText, 10);
	if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_IMPORT_QUANTITY) {
		const safeQty = sanitizeCsvText(qtyText, MAX_ERROR_SNIPPET_LENGTH);
		return { ok: false, reason: `Quantity ${safeQty} is out of range (1 to ${MAX_IMPORT_QUANTITY}).` };
	}

	const priceText = row.unit_price.trim();
	if (!PRICE_RE.test(priceText)) {
		const safePrice = sanitizeCsvText(priceText, MAX_ERROR_SNIPPET_LENGTH);
		return {
			ok: false,
			reason: `Invalid unit_price "${safePrice}". Expected a non-negative number with up to 2 decimal places.`,
		};
	}
	const priceNumber = Number(priceText);
	if (!Number.isFinite(priceNumber) || priceNumber < 0 || priceNumber > MAX_IMPORT_UNIT_PRICE) {
		const safePrice = sanitizeCsvText(priceText, MAX_ERROR_SNIPPET_LENGTH);
		return {
			ok: false,
			reason: `unit_price "${safePrice}" is out of range (0 to ${MAX_IMPORT_UNIT_PRICE}).`,
		};
	}
	const unitPrice = priceNumber.toFixed(2);

	const orderDate = row.order_date.trim();
	if (!isRealIsoDate(orderDate)) {
		const safeDate = sanitizeCsvText(orderDate, MAX_ERROR_SNIPPET_LENGTH);
		return {
			ok: false,
			reason: `Invalid order_date "${safeDate}". Expected a real date in YYYY-MM-DD format.`,
		};
	}

	const statusRaw = row.status.trim().toLowerCase();
	if (!ORDER_STATUS_SET.has(statusRaw)) {
		const safeStatus = sanitizeCsvText(row.status, MAX_ERROR_SNIPPET_LENGTH);
		return {
			ok: false,
			reason: `Invalid status "${safeStatus}". Allowed: ${ORDER_STATUSES.join(", ")}.`,
		};
	}

	const notes = row.notes !== undefined && row.notes.trim().length > 0 ? row.notes.trim().slice(0, 500) : null;

	return {
		ok: true,
		value: {
			rowNumber: row.rowNumber,
			customer_id: customerId,
			product_id: productId,
			quantity,
			unit_price: unitPrice,
			order_date: orderDate,
			status: statusRaw as OrderStatus,
			notes,
		},
	};
}

function getPgCode(error: unknown): string | undefined {
	if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
		return error.code;
	}
	return undefined;
}

export type ForeignKeyTarget = "customer" | "product";

/**
 * Turn a row-level Postgres error into a user-friendly, non-retryable reason.
 * Returns null if the error is transient/infrastructure and the message should retry.
 * Pass `fkTarget` from the INSERT statement that threw so 23503 always names the
 * exact missing customer_id or product_id even when Postgres omits error.detail.
 */
export function classifyRowDbError(
	error: unknown,
	row: ValidatedImportRow,
	fkTarget?: ForeignKeyTarget,
): string | null {
	const code = getPgCode(error);
	if (!code || !NON_RETRYABLE_PG_CODES.has(code)) {
		return null;
	}
	if (code === "23503") {
		const constraint =
			error && typeof error === "object" && "constraint" in error && typeof error.constraint === "string"
				? error.constraint
				: "";
		const detail =
			error && typeof error === "object" && "detail" in error && typeof error.detail === "string"
				? error.detail
				: "";
		const safeCustomer = sanitizeCsvText(row.customer_id, MAX_ERROR_SNIPPET_LENGTH);
		const safeProduct = sanitizeCsvText(row.product_id, MAX_ERROR_SNIPPET_LENGTH);
		if (
			fkTarget === "customer" ||
			constraint === "orders_org_id_customer_id_fkey" ||
			detail.includes("customer_id")
		) {
			return `Unknown customer_id "${safeCustomer}" for this company.`;
		}
		if (
			fkTarget === "product" ||
			constraint === "order_items_org_id_product_id_fkey" ||
			detail.includes("product_id")
		) {
			return `Unknown product_id "${safeProduct}" for this company.`;
		}
		return `Unknown customer_id "${safeCustomer}" or product_id "${safeProduct}" for this company.`;
	}
	if (code === "23514") {
		return "Row failed a database check constraint (verify quantity, unit_price, and status).";
	}
	if (code === "22007" || code === "22008") {
		return `Invalid order_date "${sanitizeCsvText(row.order_date, MAX_ERROR_SNIPPET_LENGTH)}".`;
	}
	if (code === "22P02" || code === "22003") {
		return "Row contains an invalid numeric or field format.";
	}
	if (code === "22001") {
		return "A text value in this row exceeds the maximum column length.";
	}
	return "Row failed database validation.";
}

async function defaultCheckAuthority(
	authDb: D1Database,
	tenant: OrderImportQueueMessage["tenant"],
): Promise<ConsumerAuthorityCheck> {
	const resolved = await resolveTenantContext(
		authDb,
		{ sub: tenant.userId, org_id: tenant.orgId, azp: "" },
		tenant.requestId,
	);
	if (!resolved.ok) {
		const scope = await resolveCompanyDbContext(authDb, tenant.orgId);
		return {
			ok: false,
			scope,
			reason: "Import refused: the user who started this import is no longer a member of the company.",
		};
	}
	if (!canImportOrders(resolved.ctx.role)) {
		return {
			ok: false,
			scope: resolved.ctx,
			reason: `Import refused: the user who started this import no longer has a role that may import orders (current role: ${resolved.ctx.role}).`,
		};
	}
	return { ok: true, ctx: resolved.ctx };
}

async function recordImportError(
	client: ConsumerDbClient,
	orgId: string,
	importId: string,
	rowNumber: number,
	reason: string,
	rawPreview: string,
): Promise<void> {
	await client.query(
		`INSERT INTO public.import_errors (org_id, import_id, row_number, reason, raw_preview)
		 VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
		[
			orgId,
			importId,
			rowNumber,
			clipText(reason, MAX_IMPORT_ERROR_REASON_LENGTH),
			clipText(rawPreview, MAX_IMPORT_RAW_PREVIEW_LENGTH),
		],
	);
}

async function markImportRefused(
	client: ConsumerDbClient,
	orgId: string,
	importId: string,
	reason: string,
): Promise<void> {
	await client.query(
		`UPDATE public.imports
		 SET status = 'refused',
		     failure_reason = COALESCE(failure_reason, $3),
		     updated_at = NOW(),
		     finished_at = COALESCE(finished_at, NOW())
		 WHERE org_id = $1 AND import_id = $2`,
		[orgId, importId, clipText(reason, MAX_IMPORT_ERROR_REASON_LENGTH)],
	);
}

/**
 * Recompute an import's status strictly from committed rows in `orders` and
 * `import_errors` — never from incremented counters that could drift on retry.
 * Refused imports stay refused.
 */
export async function recomputeImportStatus(
	client: ConsumerDbClient,
	orgId: string,
	importId: string,
): Promise<void> {
	const headerRes = await client.query(
		`SELECT status, total_rows FROM public.imports WHERE org_id = $1 AND import_id = $2`,
		[orgId, importId],
	);
	const header = headerRes.rows[0];
	if (!header) {
		return;
	}
	if (header.status === "refused") {
		return;
	}

	const totalRows = Number(header.total_rows ?? 0);
	const countsRes = await client.query(
		`SELECT
			(SELECT COUNT(*)::int FROM public.orders WHERE org_id = $1 AND import_id = $2) AS done_rows,
			(SELECT COUNT(*)::int FROM public.import_errors WHERE org_id = $1 AND import_id = $2) AS failed_rows`,
		[orgId, importId],
	);
	const doneRows = Number(countsRes.rows[0]?.done_rows ?? 0);
	const failedRows = Number(countsRes.rows[0]?.failed_rows ?? 0);

	if (doneRows + failedRows >= totalRows) {
		const finalStatus = failedRows > 0 ? "completed_with_errors" : "completed";
		await client.query(
			`UPDATE public.imports
			 SET status = $3,
			     updated_at = NOW(),
			     finished_at = COALESCE(finished_at, NOW())
			 WHERE org_id = $1 AND import_id = $2 AND status <> 'refused'`,
			[orgId, importId, finalStatus],
		);
		return;
	}

	await client.query(
		`UPDATE public.imports
		 SET status = 'processing',
		     updated_at = NOW()
		 WHERE org_id = $1 AND import_id = $2 AND status = 'queued'`,
		[orgId, importId],
	);
}

/**
 * Consume a batch from `learn-mcp-step-12-order-imports`.
 */
export async function processOrderImportBatch(
	batch: QueueBatchLike,
	deps: OrderImportConsumerDeps,
): Promise<ImportBatchStats> {
	const logger = deps.logger ?? console;
	const checkAuthority =
		deps.checkAuthority ?? ((tenant) => defaultCheckAuthority(deps.authDb, tenant));
	const runWithTenantDb: ConsumerWithTenantDb =
		deps.runWithTenantDb ??
		((scope, fn) =>
			withTenantDb(scope, deps.dbBindings, async (client) =>
				fn({
					query: async (sql, params) => {
						const res = await client.query(sql, params);
						return {
							rows: (res.rows ?? []) as Array<Record<string, unknown>>,
							rowCount: res.rowCount,
						};
					},
				}),
			));

	const stats: ImportBatchStats = {
		acked: 0,
		retried: 0,
		inserted: 0,
		duplicatesSkipped: 0,
		failedRows: 0,
		refused: 0,
	};

	for (const message of batch.messages) {
		const parsed = OrderImportQueueMessageSchema.safeParse(message.body);
		if (!parsed.success) {
			logger.error("order_imports_consumer: dropping malformed message", {
				messageId: message.id,
			});
			message.ack();
			stats.acked += 1;
			continue;
		}

		const msg = parsed.data;
		const { tenant, importId, rows } = msg;

		try {
			// Re-check live membership and role in D1 right before touching any data.
			const authority = await checkAuthority(tenant);
			if (!authority.ok) {
				logger.warn("order_imports_consumer: authority revoked mid-import", {
					orgId: tenant.orgId,
					userId: tenant.userId,
					requestId: tenant.requestId,
					importId,
					reason: authority.reason,
				});
				if (authority.scope) {
					await runWithTenantDb(authority.scope, async (client) => {
						const headerRes = await client.query(
							`SELECT created_by FROM public.imports WHERE org_id = $1 AND import_id = $2`,
							[tenant.orgId, importId],
						);
						const header = headerRes.rows[0];
						if (!header || header.created_by !== tenant.userId) {
							return;
						}
						await markImportRefused(client, tenant.orgId, importId, authority.reason);
					});
				}
				message.ack();
				stats.acked += 1;
				stats.refused += 1;
				continue;
			}

			const scope = authority.ctx;
			const outcome = await runWithTenantDb(scope, async (client) => {
				// Confirm the import belongs to this verified company and creator.
				const headerRes = await client.query(
					`SELECT import_id, created_by, status FROM public.imports WHERE org_id = $1 AND import_id = $2`,
					[tenant.orgId, importId],
				);
				const header = headerRes.rows[0];
				if (!header) {
					return { kind: "missing" as const, inserted: 0, duplicates: 0, failed: 0 };
				}
				if (header.created_by !== tenant.userId) {
					return { kind: "wrong_creator" as const, inserted: 0, duplicates: 0, failed: 0 };
				}
				if (header.status === "refused") {
					return { kind: "refused" as const, inserted: 0, duplicates: 0, failed: 0 };
				}

				let inserted = 0;
				let duplicates = 0;
				let failed = 0;

				for (const rawRow of rows) {
					const rawPreview = formatRawPreview(rawRow);
					const check = validateImportRow(rawRow);
					if (!check.ok) {
						await recordImportError(
							client,
							tenant.orgId,
							importId,
							rawRow.rowNumber,
							check.reason,
							rawPreview,
						);
						failed += 1;
						continue;
					}

					const row = check.value;
					const orderId = buildImportedOrderId(importId, row.rowNumber);

					// Savepoint isolates per-row FK/check failures so valid rows in the batch still commit.
					await client.query("SAVEPOINT import_row");
					let fkTarget: ForeignKeyTarget = "customer";
					try {
						const insertOrderRes = await client.query(
							`INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status, import_id, import_row_number)
							 VALUES ($1, $2, $3, $4, $5, $6, $7)
							 ON CONFLICT DO NOTHING
							 RETURNING order_id`,
							[
								tenant.orgId,
								orderId,
								row.customer_id,
								row.order_date,
								row.status,
								importId,
								row.rowNumber,
							],
						);

						if (insertOrderRes.rows.length === 0) {
							await client.query("RELEASE SAVEPOINT import_row");
							duplicates += 1;
							continue;
						}

						fkTarget = "product";
						await client.query(
							`INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price, notes)
							 VALUES ($1, $2, $3, $4, $5, $6)
							 ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
							[
								tenant.orgId,
								orderId,
								row.product_id,
								row.quantity,
								row.unit_price,
								row.notes,
							],
						);
						await client.query("RELEASE SAVEPOINT import_row");
						inserted += 1;
					} catch (rowError) {
						await client.query("ROLLBACK TO SAVEPOINT import_row");
						await client.query("RELEASE SAVEPOINT import_row");
						const nonRetryableReason = classifyRowDbError(rowError, row, fkTarget);
						if (!nonRetryableReason) {
							// Transient/infra error: abort this message so the queue retries it.
							throw rowError;
						}
						await recordImportError(
							client,
							tenant.orgId,
							importId,
							row.rowNumber,
							nonRetryableReason,
							rawPreview,
						);
						failed += 1;
					}
				}

				await recomputeImportStatus(client, tenant.orgId, importId);
				return { kind: "processed" as const, inserted, duplicates, failed };
			});

			if (outcome.kind === "missing" || outcome.kind === "wrong_creator") {
				logger.warn("order_imports_consumer: import ownership check failed", {
					orgId: tenant.orgId,
					userId: tenant.userId,
					importId,
					kind: outcome.kind,
				});
			} else if (outcome.kind === "refused") {
				stats.refused += 1;
			} else {
				stats.inserted += outcome.inserted;
				stats.duplicatesSkipped += outcome.duplicates;
				stats.failedRows += outcome.failed;
			}

			message.ack();
			stats.acked += 1;
		} catch (error) {
			if (error instanceof TenantDatabaseConfigError) {
				// Missing database binding for a dedicated tenant will not resolve on rapid retry.
				logger.error("order_imports_consumer: tenant database binding missing", {
					orgId: tenant.orgId,
					importId,
				});
				message.retry({ delaySeconds: DLQ_RETRY_DELAY_SECONDS });
				stats.retried += 1;
				continue;
			}
			logger.error("order_imports_consumer: transient failure, retrying message", {
				messageId: message.id,
				orgId: tenant.orgId,
				importId,
				code: getPgCode(error),
			});
			message.retry({ delaySeconds: CONSUMER_RETRY_DELAY_SECONDS });
			stats.retried += 1;
		}
	}

	return stats;
}

/**
 * Consume exhausted messages from `learn-mcp-step-12-order-imports-dlq`.
 * Marks every un-imported row in each message as failed with a clear reason and
 * recomputes the import status so the import finishes instead of waiting forever.
 */
export async function processOrderImportDlqBatch(
	batch: QueueBatchLike,
	deps: OrderImportConsumerDeps,
): Promise<{ acked: number; retried: number; rowsMarkedFailed: number }> {
	const logger = deps.logger ?? console;
	const lookupCompanyScope =
		deps.lookupCompanyScope ?? ((orgId: string) => resolveCompanyDbContext(deps.authDb, orgId));
	const runWithTenantDb: ConsumerWithTenantDb =
		deps.runWithTenantDb ??
		((scope, fn) =>
			withTenantDb(scope, deps.dbBindings, async (client) =>
				fn({
					query: async (sql, params) => {
						const res = await client.query(sql, params);
						return {
							rows: (res.rows ?? []) as Array<Record<string, unknown>>,
							rowCount: res.rowCount,
						};
					},
				}),
			));

	let acked = 0;
	let retried = 0;
	let rowsMarkedFailed = 0;

	for (const message of batch.messages) {
		const parsed = OrderImportQueueMessageSchema.safeParse(message.body);
		if (!parsed.success) {
			logger.error("order_imports_dlq: dropping malformed DLQ message", {
				messageId: message.id,
			});
			message.ack();
			acked += 1;
			continue;
		}

		const msg = parsed.data;
		const { tenant, importId, rows } = msg;

		try {
			const scope = await lookupCompanyScope(tenant.orgId);
			if (!scope) {
				logger.warn("order_imports_dlq: company no longer exists", {
					orgId: tenant.orgId,
					importId,
				});
				message.ack();
				acked += 1;
				continue;
			}

			const marked = await runWithTenantDb(scope, async (client) => {
				const headerRes = await client.query(
					`SELECT created_by, status FROM public.imports WHERE org_id = $1 AND import_id = $2`,
					[tenant.orgId, importId],
				);
				const header = headerRes.rows[0];
				if (!header || header.created_by !== tenant.userId) {
					return 0;
				}
				if (header.status === "refused") {
					return 0;
				}

				const rowNumbers = rows.map((r) => r.rowNumber);
				const alreadyDoneRes = await client.query(
					`SELECT import_row_number FROM public.orders
					 WHERE org_id = $1 AND import_id = $2 AND import_row_number = ANY($3::int[])`,
					[tenant.orgId, importId, rowNumbers],
				);
				const alreadyDone = new Set<number>(
					alreadyDoneRes.rows.map((r) => Number(r.import_row_number)),
				);

				let count = 0;
				for (const row of rows) {
					if (alreadyDone.has(row.rowNumber)) {
						continue;
					}
					await recordImportError(
						client,
						tenant.orgId,
						importId,
						row.rowNumber,
						DLQ_EXHAUSTED_REASON,
						formatRawPreview(row),
					);
					count += 1;
				}

				await recomputeImportStatus(client, tenant.orgId, importId);
				return count;
			});

			rowsMarkedFailed += marked;
			message.ack();
			acked += 1;
		} catch (error) {
			logger.error("order_imports_dlq: failed to record exhausted message", {
				messageId: message.id,
				orgId: tenant.orgId,
				importId,
				code: getPgCode(error),
			});
			message.retry({ delaySeconds: DLQ_RETRY_DELAY_SECONDS });
			retried += 1;
		}
	}

	return { acked, retried, rowsMarkedFailed };
}
