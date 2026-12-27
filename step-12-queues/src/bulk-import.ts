// Bulk order CSV validation, chunking, and queue producer helpers.
// Step 12: Background Work with Queues.
//
// Security & reliability rules:
//   - The company (orgId) and user (userId) come strictly from the verified
//     TenantContext wrapped in the Step 7 TenantEnvelope — never from a CSV column.
//   - CSV input is bounded by byte size and row count so tool calls stay small
//     inside model context and well under Cloudflare Queues limits (128 KiB/message,
//     100 messages / 256 KiB per sendBatch call).
//   - Every message carries at most IMPORT_BATCH_SIZE (50) rows and a deterministic
//     1-based rowNumber so the consumer can write idempotently on at-least-once delivery.

import { z } from "zod";
import { createTenantEnvelope, type TenantContext } from "./tenant.ts";

export const IMPORT_BATCH_SIZE = 50;
export const MAX_IMPORT_CSV_BYTES = 256 * 1024; // 256 KiB
export const MAX_IMPORT_ROWS = 1_000;
export const MAX_QUEUE_MESSAGE_BYTES = 128 * 1024; // Cloudflare Queues limit
export const MAX_QUEUE_SEND_BATCH_MESSAGES = 100; // Cloudflare Queues sendBatch limit
export const MAX_QUEUE_SEND_BATCH_BYTES = 256 * 1024; // Cloudflare Queues sendBatch limit
export const MAX_RAW_CELL_LENGTH = 500;
export const MAX_ERROR_SNIPPET_LENGTH = 80;
export const DEFAULT_STATUS_ERROR_LIMIT = 10;
export const MAX_STATUS_ERROR_LIMIT = 20;
export const MAX_STATUS_ERROR_SUMMARY_GROUPS = 10;
export const MAX_SAMPLE_ROWS_PER_REASON = 3;

/**
 * Strip line breaks and control characters from untrusted CSV data before putting
 * it into error text or previews, and truncate to a strict length limit.
 */
export function sanitizeCsvText(value: string, maxLen: number = MAX_ERROR_SNIPPET_LENGTH): string {
	return value
		.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, maxLen);
}

export const REQUIRED_CSV_HEADERS = [
	"customer_id",
	"product_id",
	"quantity",
	"unit_price",
	"order_date",
	"status",
] as const;

export const OPTIONAL_CSV_HEADERS = ["notes"] as const;

const ALLOWED_CSV_HEADERS = new Set<string>([...REQUIRED_CSV_HEADERS, ...OPTIONAL_CSV_HEADERS]);
const FORBIDDEN_TENANT_HEADERS = new Set<string>([
	"org_id",
	"orgid",
	"organization_id",
	"company",
	"company_id",
	"tenant",
	"tenant_id",
	"user_id",
	"userid",
]);

const textEncoder = new TextEncoder();

export class BulkImportValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BulkImportValidationError";
	}
}

export const TenantEnvelopeSchema = z.object({
	orgId: z.string().min(1),
	userId: z.string().min(1),
	requestId: z.string().min(1),
});

export const RawImportRowSchema = z.object({
	rowNumber: z.number().int().min(1),
	customer_id: z.string().max(MAX_RAW_CELL_LENGTH),
	product_id: z.string().max(MAX_RAW_CELL_LENGTH),
	quantity: z.string().max(MAX_RAW_CELL_LENGTH),
	unit_price: z.string().max(MAX_RAW_CELL_LENGTH),
	order_date: z.string().max(MAX_RAW_CELL_LENGTH),
	status: z.string().max(MAX_RAW_CELL_LENGTH),
	notes: z.string().max(MAX_RAW_CELL_LENGTH).optional(),
	// Set when a data row has the wrong column count so the rest of the file still imports.
	parseError: z.string().max(500).optional(),
	rawPreview: z.string().max(MAX_RAW_CELL_LENGTH).optional(),
});
export type RawImportRow = z.output<typeof RawImportRowSchema>;

export const OrderImportQueueMessageSchema = z.object({
	version: z.literal(1),
	tenant: TenantEnvelopeSchema,
	importId: z.string().min(1),
	batchIndex: z.number().int().min(0),
	totalBatches: z.number().int().min(1),
	rows: z.array(RawImportRowSchema).min(1).max(IMPORT_BATCH_SIZE),
});
export type OrderImportQueueMessage = z.output<typeof OrderImportQueueMessageSchema>;

export const BulkImportOrdersInput = z
	.object({
		csv: z
			.string()
			.min(1, "csv cannot be empty.")
			.max(
				MAX_IMPORT_CSV_BYTES,
				`CSV exceeds the ${MAX_IMPORT_CSV_BYTES / 1024} KiB limit. Split the file into smaller imports (file uploads will remove this limit once supported by clients).`,
			)
			.describe(
				`CSV text with header row: ${REQUIRED_CSV_HEADERS.join(",")} (optional column: notes). Maximum ${MAX_IMPORT_CSV_BYTES / 1024} KiB and ${MAX_IMPORT_ROWS} data rows per call. Do not include org_id or company columns — the company comes from the signed-in token.`,
			),
	})
	.strict();
export type BulkImportOrdersParams = z.output<typeof BulkImportOrdersInput>;

export const BulkImportOrdersOutput = z.object({
	import_id: z.string(),
	status: z.literal("queued"),
	total_rows: z.number().int().min(1),
	total_batches: z.number().int().min(1),
	batch_size: z.number().int().min(1),
});
export type BulkImportOrdersResult = z.output<typeof BulkImportOrdersOutput>;

export const ImportStatusEnum = z.enum([
	"queued",
	"processing",
	"completed",
	"completed_with_errors",
	"refused",
]);
export type ImportStatus = z.output<typeof ImportStatusEnum>;

export const GetImportStatusInput = z
	.object({
		import_id: z
			.string()
			.min(1, "import_id is required.")
			.max(100, "import_id is too long.")
			.describe("The import_id returned by bulk_import_orders."),
		error_limit: z
			.number()
			.int()
			.min(1)
			.max(MAX_STATUS_ERROR_LIMIT)
			.default(DEFAULT_STATUS_ERROR_LIMIT)
			.describe(`Maximum individual failed rows to return (1 to ${MAX_STATUS_ERROR_LIMIT}, default ${DEFAULT_STATUS_ERROR_LIMIT}).`),
		error_offset: z
			.number()
			.int()
			.min(0)
			.default(0)
			.describe("Pagination offset into individual failed rows (use next_error_offset from the previous response)."),
	})
	.strict();
export type GetImportStatusParams = z.output<typeof GetImportStatusInput>;

export const ImportErrorSummaryGroupSchema = z.object({
	reason: z.string(),
	count: z.number().int().min(1),
	sample_rows: z.array(z.number().int().min(1)),
});

export const ImportErrorDetailSchema = z.object({
	row_number: z.number().int().min(1),
	reason: z.string(),
});

export const GetImportStatusOutput = z.object({
	import_id: z.string(),
	status: ImportStatusEnum,
	finished: z.boolean(),
	total_rows: z.number().int().min(0),
	rows_done: z.number().int().min(0),
	rows_failed: z.number().int().min(0),
	rows_remaining: z.number().int().min(0),
	failure_reason: z.string().nullable(),
	created_at: z.string(),
	updated_at: z.string(),
	finished_at: z.string().nullable(),
	error_summary: z.array(ImportErrorSummaryGroupSchema),
	error_summary_omitted_reasons: z.number().int().min(0),
	error_summary_omitted_rows: z.number().int().min(0),
	errors: z.array(ImportErrorDetailSchema),
	error_offset: z.number().int().min(0),
	errors_truncated: z.boolean(),
	next_error_offset: z.number().int().min(0).nullable(),
});
export type GetImportStatusResult = z.output<typeof GetImportStatusOutput>;

export interface ImportQueueProducer {
	sendBatch(messages: Iterable<{ body: OrderImportQueueMessage }>): Promise<unknown>;
}

export interface ImportQueryResult {
	rows?: Array<Record<string, unknown>>;
}

export interface ImportDbClient {
	query(sql: string, params?: Array<unknown>): Promise<ImportQueryResult>;
}

export type RunWithTenantDb = <T>(fn: (client: ImportDbClient) => Promise<T>) => Promise<T>;

export interface EnqueueOrderImportDeps {
	ctx: TenantContext;
	csv: string;
	queue: ImportQueueProducer;
	runWithTenantDb: RunWithTenantDb;
	importId?: string;
}

/**
 * Check whether the caller's live role may run bulk order imports.
 * Re-checked both at enqueue time and inside the queue consumer so a mid-run
 * removal or demotion stops remaining batches from writing.
 */
export function canImportOrders(role: string): boolean {
	return role === "owner" || role === "admin";
}

/**
 * Parse RFC-4180 CSV text into rows of string cells (supports quoted fields,
 * escaped double quotes `""`, and CRLF/LF line endings).
 */
function parseCsvRecords(input: string): Array<Array<string>> {
	const cleaned = input.startsWith("\uFEFF") ? input.slice(1) : input;
	const records: Array<Array<string>> = [];
	let row: Array<string> = [];
	let field = "";
	let inQuotes = false;

	for (let i = 0; i < cleaned.length; i += 1) {
		const ch = cleaned[i];
		if (inQuotes) {
			if (ch === '"') {
				if (cleaned[i + 1] === '"') {
					field += '"';
					i += 1;
				} else {
					inQuotes = false;
				}
			} else {
				field += ch;
			}
			continue;
		}

		if (ch === '"') {
			if (field.length > 0) {
				throw new BulkImportValidationError(
					`Invalid CSV quoting near row ${records.length + 1}. Wrap the entire field in double quotes and escape inner quotes as "".`,
				);
			}
			inQuotes = true;
		} else if (ch === ",") {
			row.push(field);
			field = "";
		} else if (ch === "\r" || ch === "\n") {
			if (ch === "\r" && cleaned[i + 1] === "\n") {
				i += 1;
			}
			row.push(field);
			field = "";
			// Skip trailing/completely empty lines.
			if (row.some((cell) => cell.trim().length > 0)) {
				records.push(row);
			}
			row = [];
		} else {
			field += ch;
		}
	}

	if (inQuotes) {
		throw new BulkImportValidationError(
			"Invalid CSV: unclosed double quote. Close all quoted fields before calling bulk_import_orders.",
		);
	}

	if (field.length > 0 || row.length > 0) {
		row.push(field);
		if (row.some((cell) => cell.trim().length > 0)) {
			records.push(row);
		}
	}

	return records;
}

/**
 * Validate CSV size limits, headers, and row count, then convert data rows into
 * raw queue payloads with stable 1-based row numbers. Field values (dates, numbers,
 * statuses, foreign keys) are validated in the consumer so bad rows are recorded in
 * `import_errors` while good rows still import.
 */
export function parseOrderCsv(csv: string): Array<RawImportRow> {
	const byteLength = textEncoder.encode(csv).byteLength;
	if (byteLength === 0 || csv.trim().length === 0) {
		throw new BulkImportValidationError("CSV text is empty. Provide a header row and at least one order row.");
	}
	if (byteLength > MAX_IMPORT_CSV_BYTES) {
		throw new BulkImportValidationError(
			`CSV is ${byteLength} bytes, which exceeds the ${MAX_IMPORT_CSV_BYTES} byte (${MAX_IMPORT_CSV_BYTES / 1024} KiB) limit. Split it into smaller imports.`,
		);
	}

	const records = parseCsvRecords(csv);
	if (records.length === 0) {
		throw new BulkImportValidationError("CSV text has no header row.");
	}

	const rawHeaders = records[0].map((h) => h.trim().toLowerCase());
	const seenHeaders = new Set<string>();
	for (const header of rawHeaders) {
		if (!header) {
			throw new BulkImportValidationError(
				`CSV header contains an empty column name. Expected: ${REQUIRED_CSV_HEADERS.join(", ")} (optional: notes).`,
			);
		}
		if (FORBIDDEN_TENANT_HEADERS.has(header)) {
			throw new BulkImportValidationError(
				`CSV header "${header}" is not allowed. The company and user always come from your signed-in token, never from the CSV.`,
			);
		}
		if (seenHeaders.has(header)) {
			throw new BulkImportValidationError(`CSV header contains duplicate column "${header}".`);
		}
		if (!ALLOWED_CSV_HEADERS.has(header)) {
			throw new BulkImportValidationError(
				`Unknown CSV column "${header}". Allowed columns: ${REQUIRED_CSV_HEADERS.join(", ")} (optional: notes).`,
			);
		}
		seenHeaders.add(header);
	}

	const missingHeaders = REQUIRED_CSV_HEADERS.filter((col) => !seenHeaders.has(col));
	if (missingHeaders.length > 0) {
		throw new BulkImportValidationError(
			`CSV is missing required column(s): ${missingHeaders.join(", ")}. Required header: ${REQUIRED_CSV_HEADERS.join(",")}.`,
		);
	}

	const dataRecords = records.slice(1);
	if (dataRecords.length === 0) {
		throw new BulkImportValidationError(
			"CSV has a header row but no data rows. Add at least one order row and try again.",
		);
	}
	if (dataRecords.length > MAX_IMPORT_ROWS) {
		throw new BulkImportValidationError(
			`CSV has ${dataRecords.length} data rows, which exceeds the ${MAX_IMPORT_ROWS}-row limit per call. Split the CSV into smaller imports.`,
		);
	}

	const indexOf = (name: string): number => rawHeaders.indexOf(name);
	const colCustomer = indexOf("customer_id");
	const colProduct = indexOf("product_id");
	const colQuantity = indexOf("quantity");
	const colUnitPrice = indexOf("unit_price");
	const colOrderDate = indexOf("order_date");
	const colStatus = indexOf("status");
	const colNotes = indexOf("notes");

	return dataRecords.map((cells, idx) => {
		const rowNumber = idx + 1;
		if (cells.length !== rawHeaders.length) {
			// Record wrong-column rows as per-row failures so the rest of the file still imports.
			// They still count toward MAX_IMPORT_ROWS and keep their original 1-based rowNumber.
			return {
				rowNumber,
				customer_id: "",
				product_id: "",
				quantity: "",
				unit_price: "",
				order_date: "",
				status: "",
				parseError: sanitizeCsvText(
					`Row ${rowNumber} has ${cells.length} column(s), expected ${rawHeaders.length}. Quote any field that contains commas.`,
					500,
				),
				rawPreview: sanitizeCsvText(cells.join(","), MAX_RAW_CELL_LENGTH),
			};
		}

		const clip = (raw: string | undefined): string => (raw ?? "").trim().slice(0, MAX_RAW_CELL_LENGTH);
		const notesRaw = colNotes >= 0 ? clip(cells[colNotes]) : "";

		const row: RawImportRow = {
			rowNumber,
			customer_id: clip(cells[colCustomer]),
			product_id: clip(cells[colProduct]),
			quantity: clip(cells[colQuantity]),
			unit_price: clip(cells[colUnitPrice]),
			order_date: clip(cells[colOrderDate]),
			status: clip(cells[colStatus]),
			...(notesRaw ? { notes: notesRaw } : {}),
		};
		return row;
	});
}

/**
 * Split rows into fixed-size batches (default 50 rows per queue message).
 */
export function chunkRows<T>(rows: Array<T>, batchSize: number = IMPORT_BATCH_SIZE): Array<Array<T>> {
	const chunks: Array<Array<T>> = [];
	for (let i = 0; i < rows.length; i += batchSize) {
		chunks.push(rows.slice(i, i + batchSize));
	}
	return chunks;
}

/**
 * Group serialized queue messages so every sendBatch() call respects both
 * Cloudflare's 100-message cap and 256 KiB batch-size cap.
 */
export function chunkQueueMessagesForSend(
	messages: Array<OrderImportQueueMessage>,
): Array<Array<{ body: OrderImportQueueMessage }>> {
	const groups: Array<Array<{ body: OrderImportQueueMessage }>> = [];
	let current: Array<{ body: OrderImportQueueMessage }> = [];
	let currentBytes = 0;

	for (const body of messages) {
		const messageBytes = textEncoder.encode(JSON.stringify(body)).byteLength;
		if (messageBytes > MAX_QUEUE_MESSAGE_BYTES) {
			throw new BulkImportValidationError(
				`Import batch ${body.batchIndex + 1} is ${messageBytes} bytes, exceeding the ${MAX_QUEUE_MESSAGE_BYTES / 1024} KiB queue message limit. Shorten cell values (such as notes) and retry.`,
			);
		}

		const exceedsCount = current.length >= MAX_QUEUE_SEND_BATCH_MESSAGES;
		const exceedsBytes = current.length > 0 && currentBytes + messageBytes > MAX_QUEUE_SEND_BATCH_BYTES;
		if (exceedsCount || exceedsBytes) {
			groups.push(current);
			current = [];
			currentBytes = 0;
		}
		current.push({ body });
		currentBytes += messageBytes;
	}

	if (current.length > 0) {
		groups.push(current);
	}
	return groups;
}

/**
 * Validate the CSV, record a new row in `public.imports` for the verified company,
 * split rows into batches of 50 wrapped in the Step 7 tenant envelope, enqueue all
 * batches, and return the import ID right away.
 */
export async function enqueueOrderImport(
	deps: EnqueueOrderImportDeps,
): Promise<BulkImportOrdersResult> {
	const { ctx, csv, queue, runWithTenantDb } = deps;
	const rows = parseOrderCsv(csv);
	const rowChunks = chunkRows(rows, IMPORT_BATCH_SIZE);
	const importId = deps.importId ?? `IMP-${crypto.randomUUID()}`;
	const tenant = createTenantEnvelope(ctx);

	const messages: Array<OrderImportQueueMessage> = rowChunks.map((batchRows, batchIndex) => ({
		version: 1,
		tenant,
		importId,
		batchIndex,
		totalBatches: rowChunks.length,
		rows: batchRows,
	}));

	// Validate every message against both schema and queue size limits before writing to Neon.
	const sendGroups = chunkQueueMessagesForSend(messages);

	await runWithTenantDb(async (client) => {
		await client.query(
			`INSERT INTO public.imports (org_id, import_id, created_by, status, total_rows, total_batches)
			 VALUES ($1, $2, $3, 'queued', $4, $5)`,
			[ctx.orgId, importId, ctx.userId, rows.length, rowChunks.length],
		);
	});

	try {
		for (const group of sendGroups) {
			await queue.sendBatch(group);
		}
	} catch (error) {
		// Mark the header refused so a failed enqueue does not leave an import stuck in 'queued'.
		await runWithTenantDb(async (client) => {
			await client.query(
				`UPDATE public.imports
				 SET status = 'refused',
				     failure_reason = $3,
				     updated_at = NOW(),
				     finished_at = NOW()
				 WHERE org_id = $1 AND import_id = $2`,
				[ctx.orgId, importId, "Failed to enqueue import batches. Please retry the import."],
			);
		}).catch(() => {});
		throw error;
	}

	return {
		import_id: importId,
		status: "queued",
		total_rows: rows.length,
		total_batches: rowChunks.length,
		batch_size: IMPORT_BATCH_SIZE,
	};
}

function toIsoString(value: unknown): string {
	if (value instanceof Date) {
		return value.toISOString();
	}
	if (typeof value === "string") {
		return value;
	}
	return new Date(0).toISOString();
}

export interface GetImportStatusDeps {
	ctx: Pick<TenantContext, "orgId" | "userId">;
	importId: string;
	errorLimit?: number;
	errorOffset?: number;
	runWithTenantDb: RunWithTenantDb;
}

/**
 * Read progress and failure details for an import owned by the signed-in user in
 * their verified company (`org_id = ctx.orgId AND created_by = ctx.userId`).
 * Counts are read directly from `orders` and `import_errors` so retries never
 * inflate them. Failures are summarized by reason and paginated to keep the
 * model's context small.
 */
export async function getImportStatus(
	deps: GetImportStatusDeps,
): Promise<GetImportStatusResult | null> {
	const { ctx, importId, runWithTenantDb } = deps;
	const errorLimit = Math.min(
		Math.max(1, deps.errorLimit ?? DEFAULT_STATUS_ERROR_LIMIT),
		MAX_STATUS_ERROR_LIMIT,
	);
	const errorOffset = Math.max(0, deps.errorOffset ?? 0);

	return runWithTenantDb(async (client) => {
		const headerRes = await client.query(
			`SELECT import_id, status, total_rows, failure_reason, created_at, updated_at, finished_at
			 FROM public.imports
			 WHERE org_id = $1 AND import_id = $2 AND created_by = $3
			 LIMIT 1`,
			[ctx.orgId, importId, ctx.userId],
		);
		const header = headerRes.rows?.[0];
		if (!header) {
			return null;
		}

		const statusParsed = ImportStatusEnum.safeParse(header.status);
		const status: ImportStatus = statusParsed.success ? statusParsed.data : "processing";
		const totalRows = Number(header.total_rows ?? 0);
		const finished =
			status === "completed" || status === "completed_with_errors" || status === "refused";

		const countsRes = await client.query(
			`SELECT
				(SELECT COUNT(*)::int FROM public.orders WHERE org_id = $1 AND import_id = $2) AS rows_done,
				(SELECT COUNT(*)::int FROM public.import_errors WHERE org_id = $1 AND import_id = $2) AS rows_failed`,
			[ctx.orgId, importId],
		);
		const rowsDone = Number(countsRes.rows?.[0]?.rows_done ?? 0);
		const rowsFailed = Number(countsRes.rows?.[0]?.rows_failed ?? 0);
		const rowsRemaining =
			status === "refused" ? 0 : Math.max(0, totalRows - rowsDone - rowsFailed);

		let errorSummary: Array<{ reason: string; count: number; sample_rows: Array<number> }> = [];
		let errorSummaryOmittedReasons = 0;
		let errorSummaryOmittedRows = 0;
		let errors: Array<{ row_number: number; reason: string }> = [];

		if (rowsFailed > 0) {
			const distinctReasonsRes = await client.query(
				`SELECT COUNT(DISTINCT reason)::int AS total_reasons
				 FROM public.import_errors
				 WHERE org_id = $1 AND import_id = $2`,
				[ctx.orgId, importId],
			);
			const totalReasons = Number(distinctReasonsRes.rows?.[0]?.total_reasons ?? 0);

			const summaryRes = await client.query(
				`SELECT
					reason,
					COUNT(*)::int AS count,
					(ARRAY_AGG(row_number ORDER BY row_number ASC))[1:${MAX_SAMPLE_ROWS_PER_REASON}] AS sample_rows
				 FROM public.import_errors
				 WHERE org_id = $1 AND import_id = $2
				 GROUP BY reason
				 ORDER BY count DESC, reason ASC
				 LIMIT $3`,
				[ctx.orgId, importId, MAX_STATUS_ERROR_SUMMARY_GROUPS],
			);
			errorSummary = (summaryRes.rows ?? []).map((row) => ({
				reason: sanitizeCsvText(String(row.reason ?? ""), 500),
				count: Number(row.count ?? 0),
				sample_rows: Array.isArray(row.sample_rows)
					? row.sample_rows.slice(0, MAX_SAMPLE_ROWS_PER_REASON).map(Number)
					: [],
			}));
			const shownRows = errorSummary.reduce((sum, group) => sum + group.count, 0);
			errorSummaryOmittedReasons = Math.max(0, totalReasons - errorSummary.length);
			errorSummaryOmittedRows = Math.max(0, rowsFailed - shownRows);

			const detailRes = await client.query(
				`SELECT row_number, reason
				 FROM public.import_errors
				 WHERE org_id = $1 AND import_id = $2
				 ORDER BY row_number ASC
				 LIMIT $3 OFFSET $4`,
				[ctx.orgId, importId, errorLimit, errorOffset],
			);
			errors = (detailRes.rows ?? []).map((row) => ({
				row_number: Number(row.row_number ?? 0),
				reason: sanitizeCsvText(String(row.reason ?? ""), 500),
			}));
		}

		const nextOffsetCandidate = errorOffset + errors.length;
		const errorsTruncated = nextOffsetCandidate < rowsFailed;

		return {
			import_id: String(header.import_id),
			status,
			finished,
			total_rows: totalRows,
			rows_done: rowsDone,
			rows_failed: rowsFailed,
			rows_remaining: rowsRemaining,
			failure_reason:
				typeof header.failure_reason === "string" ? header.failure_reason : null,
			created_at: toIsoString(header.created_at),
			updated_at: toIsoString(header.updated_at),
			finished_at: header.finished_at ? toIsoString(header.finished_at) : null,
			error_summary: errorSummary,
			error_summary_omitted_reasons: errorSummaryOmittedReasons,
			error_summary_omitted_rows: errorSummaryOmittedRows,
			errors,
			error_offset: errorOffset,
			errors_truncated: errorsTruncated,
			next_error_offset: errorsTruncated ? nextOffsetCandidate : null,
		};
	});
}
