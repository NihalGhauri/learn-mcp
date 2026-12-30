// Per-user strongly consistent state using a SQLite-backed Cloudflare Durable Object.
// Step 11: Per-User State with Durable Objects (Book Lesson 17.4, 18.11, 18.12).
//
// Why this exists:
//   - The /mcp handler stays stateless (createMcpHandler, no protocol sessions).
//   - Draft orders and per-user write rate limits cannot wait for KV's eventual
//     consistency and do not belong in Neon's business tables.
//   - Each object is named strictly from the verified OAuth token via the Step 7
//     `tenantObjectName(ctx)` helper (`org:<orgId>:user:<userId>`), never from tool
//     input, so two users with the same userId in different companies never share state.

import { DurableObject } from "cloudflare:workers";
import type { CreateOrderStatus } from "./sales-queries.ts";
import { tenantObjectName, type TenantContext } from "./tenant.ts";

export const MAX_DRAFT_ITEMS = 50;
export const MAX_ITEM_QUANTITY = 10_000;
export const MAX_ITEM_NOTES_LENGTH = 500;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const WRITE_RATE_LIMIT = 20;
export const WRITE_RATE_WINDOW_MS = 60 * 1000;

export interface WriteRateLimitResult {
	allowed: boolean;
	limit: number;
	remaining: number;
	retryAfterSeconds: number;
	resetAt: string;
}

/**
 * Format a clear, recoverable error message for the model when the per-user
 * write rate limit is exceeded. Tells the model exactly when it can retry and
 * that retrying sooner will fail.
 */
export function formatRateLimitError(result: WriteRateLimitResult): string {
	return (
		`Rate limit exceeded: you have reached the limit of ${result.limit} write-tool calls per minute for your account. ` +
		`Wait ${result.retryAfterSeconds} second(s) and try again at or after ${result.resetAt}. ` +
		`Retrying sooner will fail again.`
	);
}

export interface DraftOrderItem {
	product_id: string;
	quantity: number;
	notes?: string;
}

export interface DraftOrder {
	draftId: string;
	customer_id: string | null;
	order_date: string | null;
	status: CreateOrderStatus;
	items: Array<DraftOrderItem>;
	updatedAt: number;
	expiresAt: number;
}

export interface DraftUpdateInput {
	customer_id?: string;
	order_date?: string;
	status?: CreateOrderStatus;
	item?: DraftOrderItem;
}

export interface UserStateNamespaceHolder {
	UserState: DurableObjectNamespace<UserState>;
}

/**
 * Derive the deterministic Durable Object name for the signed-in user.
 * Always built from the verified TenantContext (`org:<orgId>:user:<userId>`),
 * never from model- or caller-supplied tool arguments.
 */
export function getUserStateName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
	return tenantObjectName(ctx);
}

/**
 * Obtain the RPC stub for the signed-in user's `UserState` Durable Object.
 * Passing `ctx` (resolved once per request from the verified token + D1 lookup)
 * guarantees every request for the same company + user reaches the same instance
 * and can never cross company boundaries.
 */
export function getUserStateStub(
	namespaces: UserStateNamespaceHolder,
	ctx: Pick<TenantContext, "orgId" | "userId">,
): DurableObjectStub<UserState> {
	const name = getUserStateName(ctx);
	const id = namespaces.UserState.idFromName(name);
	return namespaces.UserState.get(id);
}

interface DraftOrderRow extends Record<string, SqlStorageValue> {
	draft_id: string;
	customer_id: string | null;
	order_date: string | null;
	status: string;
	updated_at: number;
}

interface DraftItemRow extends Record<string, SqlStorageValue> {
	product_id: string;
	quantity: number;
	notes: string | null;
}

/**
 * SQLite-backed Durable Object holding per-user ephemeral state:
 *   - `draft_order` / `draft_items`: one in-progress order built over multiple calls
 *   - `rate_limit_hits`: timestamps for the sliding per-user write rate limit
 *
 * No business records live here (orders are saved to Neon by `createOrder`),
 * and no external I/O runs inside `blockConcurrencyWhile`.
 */
export class UserState extends DurableObject {
	constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
		super(ctx, env);
		// Initialize embedded SQLite schema once before serving any RPC calls.
		ctx.blockConcurrencyWhile(async () => {
			this.ctx.storage.sql.exec(`
				CREATE TABLE IF NOT EXISTS draft_order (
					id INTEGER PRIMARY KEY CHECK (id = 1),
					draft_id TEXT NOT NULL,
					customer_id TEXT,
					order_date TEXT,
					status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid')),
					updated_at INTEGER NOT NULL
				);

				CREATE TABLE IF NOT EXISTS draft_items (
					product_id TEXT PRIMARY KEY,
					quantity INTEGER NOT NULL CHECK (quantity >= 1 AND quantity <= 10000),
					notes TEXT
				);

				CREATE TABLE IF NOT EXISTS rate_limit_hits (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					ts INTEGER NOT NULL
				);

				CREATE INDEX IF NOT EXISTS idx_rate_limit_hits_ts ON rate_limit_hits (ts);
			`);
		});
	}

	/**
	 * Read the user's current draft order from SQLite storage, or `null` if none exists.
	 */
	viewDraft(): DraftOrder | null {
		const orderRows = this.ctx.storage.sql
			.exec<DraftOrderRow>(
				`SELECT draft_id, customer_id, order_date, status, updated_at
				 FROM draft_order
				 WHERE id = 1`,
			)
			.toArray();
		const order = orderRows[0];
		if (!order) {
			return null;
		}

		const itemRows = this.ctx.storage.sql
			.exec<DraftItemRow>(
				`SELECT product_id, quantity, notes
				 FROM draft_items
				 ORDER BY product_id ASC`,
			)
			.toArray();

		return {
			draftId: order.draft_id,
			customer_id: order.customer_id,
			order_date: order.order_date,
			status: order.status === "paid" ? "paid" : "pending",
			items: itemRows.map((row) =>
				row.notes !== null
					? { product_id: row.product_id, quantity: row.quantity, notes: row.notes }
					: { product_id: row.product_id, quantity: row.quantity },
			),
			updatedAt: order.updated_at,
			expiresAt: order.updated_at + DRAFT_TTL_MS,
		};
	}

	/**
	 * Create or update the user's draft order in SQLite storage and schedule a
	 * sliding 24-hour cleanup alarm.
	 * All related SQL statements run synchronously with no `await` between them,
	 * so partial writes cannot be observed by concurrent calls.
	 */
	async saveDraftUpdate(
		input: DraftUpdateInput,
		nowMs: number = Date.now(),
	): Promise<DraftOrder> {
		const existing = this.ctx.storage.sql
			.exec<DraftOrderRow>(
				`SELECT draft_id, customer_id, order_date, status, updated_at
				 FROM draft_order
				 WHERE id = 1`,
			)
			.toArray()[0];

		const draftId = existing?.draft_id ?? crypto.randomUUID();
		const customerId =
			input.customer_id !== undefined ? input.customer_id : (existing?.customer_id ?? null);
		const orderDate =
			input.order_date !== undefined ? input.order_date : (existing?.order_date ?? null);
		const status: CreateOrderStatus =
			input.status !== undefined
				? input.status
				: existing?.status === "paid"
					? "paid"
					: "pending";

		if (input.item) {
			const existingItem = this.ctx.storage.sql
				.exec<DraftItemRow>(
					`SELECT product_id, quantity, notes FROM draft_items WHERE product_id = ?`,
					input.item.product_id,
				)
				.toArray()[0];

			if (!existingItem) {
				const countRow = this.ctx.storage.sql
					.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM draft_items")
					.one();
				if (countRow.cnt >= MAX_DRAFT_ITEMS) {
					throw new Error(`Draft cannot contain more than ${MAX_DRAFT_ITEMS} distinct products.`);
				}
			}

			const nextQuantity = existingItem
				? existingItem.quantity + input.item.quantity
				: input.item.quantity;
			if (nextQuantity > MAX_ITEM_QUANTITY) {
				throw new Error(
					`Total quantity for product "${input.item.product_id}" cannot exceed ${MAX_ITEM_QUANTITY}.`,
				);
			}
			const nextNotes =
				input.item.notes !== undefined ? input.item.notes : (existingItem?.notes ?? null);

			this.ctx.storage.sql.exec(
				`INSERT INTO draft_items (product_id, quantity, notes)
				 VALUES (?, ?, ?)
				 ON CONFLICT(product_id) DO UPDATE SET
					quantity = excluded.quantity,
					notes = excluded.notes`,
				input.item.product_id,
				nextQuantity,
				nextNotes,
			);
		}

		this.ctx.storage.sql.exec(
			`INSERT INTO draft_order (id, draft_id, customer_id, order_date, status, updated_at)
			 VALUES (1, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
				customer_id = excluded.customer_id,
				order_date = excluded.order_date,
				status = excluded.status,
				updated_at = excluded.updated_at`,
			draftId,
			customerId,
			orderDate,
			status,
			nowMs,
		);

		// Replace any earlier alarm so the draft expires 24 hours after its latest edit.
		await this.ctx.storage.setAlarm(nowMs + DRAFT_TTL_MS);

		return this.viewDraft()!;
	}

	/**
	 * Enforce a sliding-window per-user write rate limit (20 calls per 60 seconds).
	 * Runs synchronously inside the single-threaded Durable Object with no `await`s,
	 * so simultaneous parallel calls cannot both read a stale count and slip past.
	 */
	checkAndConsumeWriteLimit(
		nowMs: number = Date.now(),
		limit: number = WRITE_RATE_LIMIT,
		windowMs: number = WRITE_RATE_WINDOW_MS,
	): WriteRateLimitResult {
		const cutoff = nowMs - windowMs;
		this.ctx.storage.sql.exec("DELETE FROM rate_limit_hits WHERE ts <= ?", cutoff);

		const stats = this.ctx.storage.sql
			.exec<{ cnt: number; oldest_ts: number | null }>(
				"SELECT COUNT(*) AS cnt, MIN(ts) AS oldest_ts FROM rate_limit_hits",
			)
			.one();

		if (stats.cnt >= limit) {
			const resetMs = (stats.oldest_ts ?? nowMs) + windowMs;
			const retryAfterSeconds = Math.max(1, Math.ceil((resetMs - nowMs) / 1000));
			return {
				allowed: false,
				limit,
				remaining: 0,
				retryAfterSeconds,
				resetAt: new Date(resetMs).toISOString(),
			};
		}

		this.ctx.storage.sql.exec("INSERT INTO rate_limit_hits (ts) VALUES (?)", nowMs);
		const oldestAfterInsert = stats.oldest_ts ?? nowMs;
		return {
			allowed: true,
			limit,
			remaining: limit - (stats.cnt + 1),
			retryAfterSeconds: 0,
			resetAt: new Date(oldestAfterInsert + windowMs).toISOString(),
		};
	}

	/**
	 * Remove all draft order rows from SQLite storage and cancel the cleanup alarm.
	 * Returns `true` if a draft existed and was deleted, `false` otherwise.
	 */
	async clearDraft(): Promise<boolean> {
		const existing = this.ctx.storage.sql
			.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM draft_order WHERE id = 1")
			.one();
		this.ctx.storage.sql.exec("DELETE FROM draft_items");
		this.ctx.storage.sql.exec("DELETE FROM draft_order");
		await this.ctx.storage.deleteAlarm();
		return existing.cnt > 0;
	}

	/**
	 * Alarm handler woken by Cloudflare after 24 hours of draft inactivity.
	 * Guards against races where an edit lands just as an older alarm fires:
	 * only clears the draft if `updated_at + DRAFT_TTL_MS` has actually passed;
	 * otherwise reschedules the single active alarm for the remaining TTL.
	 */
	override async alarm(): Promise<void> {
		const row = this.ctx.storage.sql
			.exec<{ updated_at: number }>("SELECT updated_at FROM draft_order WHERE id = 1")
			.toArray()[0];
		if (!row) {
			return;
		}
		const expiresAt = row.updated_at + DRAFT_TTL_MS;
		if (Date.now() < expiresAt) {
			await this.ctx.storage.setAlarm(expiresAt);
			return;
		}
		this.ctx.storage.sql.exec("DELETE FROM draft_items");
		this.ctx.storage.sql.exec("DELETE FROM draft_order");
	}
}
