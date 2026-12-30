// Draft order Zod schemas and submission helper backed by the user's UserState DO.
// Step 11: Per-User State with Durable Objects.
//
// Design rules:
//   - No tool accepts org_id or user_id; the Durable Object is resolved from the
//     verified TenantContext via `getUserStateStub(namespaces, ctx)`.
//   - `submit_draft` validates the stored draft against the existing `CreateOrderInput`
//     schema, persists to Neon through the existing `createOrder` logic OUTSIDE the
//     Durable Object, and clears the draft ONLY after Neon commits.

import { z } from "zod";
import {
	CreateOrderInput,
	CreateOrderItemInput,
	CreateOrderStatusEnum,
	type CreateOrderResult,
	IsoDateSchema,
	type QueryableDbClient,
	createOrder,
} from "./sales-queries.ts";
import type { TenantContext } from "./tenant.ts";
import { type TenantDatabaseBindings, withTenantDb } from "./tenant-router.ts";
import type { DraftOrder, UserState } from "./user-state.ts";

// ---- Zod 4 tool input & output schemas ----

export const DraftOrderItemSchema = z.object({
	product_id: z.string(),
	quantity: z.number().int(),
	notes: z.string().optional(),
});

export const DraftOrderSchema = z.object({
	draftId: z.string(),
	customer_id: z.string().nullable(),
	order_date: z.string().nullable(),
	status: CreateOrderStatusEnum,
	items: z.array(DraftOrderItemSchema),
	updatedAt: z.number(),
	expiresAt: z.number(),
});

export const AddToDraftInput = z
	.object({
		customer_id: z
			.string()
			.trim()
			.min(1, "customer_id cannot be empty.")
			.max(64, "customer_id must be 64 characters or fewer.")
			.optional()
			.describe("Exact customer_id belonging to the signed-in company (e.g. C-101)."),
		order_date: IsoDateSchema.optional().describe(
			"Order date in YYYY-MM-DD format. Defaults to today (UTC) when submitted.",
		),
		status: CreateOrderStatusEnum.optional().describe(
			"Initial order status: pending or paid. Defaults to pending.",
		),
		item: CreateOrderItemInput.optional().describe(
			"Line item to add. If product_id is already in the draft, its quantity is added to the existing line.",
		),
	})
	.strict()
	.refine(
		(val) =>
			val.customer_id !== undefined ||
			val.order_date !== undefined ||
			val.status !== undefined ||
			val.item !== undefined,
		{
			message:
				"Provide at least one field to update (customer_id, order_date, status, or item).",
		},
	);

export const AddToDraftOutput = z.object({
	organizationId: z.string(),
	draft: DraftOrderSchema,
});

export const ViewDraftInput = z.object({}).strict();

export const ViewDraftOutput = z.object({
	organizationId: z.string(),
	hasDraft: z.boolean(),
	draft: DraftOrderSchema.nullable(),
});

export const ClearDraftInput = z.object({}).strict();

export const ClearDraftOutput = z.object({
	organizationId: z.string(),
	cleared: z.boolean(),
});

export const SubmitDraftInput = z.object({}).strict();

export const SubmitDraftOutput = z.object({
	organizationId: z.string(),
	draftCleared: z.boolean(),
	order_id: z.string(),
	customer_id: z.string(),
	customer_name: z.string(),
	order_date: z.string(),
	status: CreateOrderStatusEnum,
	item_count: z.number().int(),
	order_total: z.string(),
	items: z.array(
		z.object({
			product_id: z.string(),
			sku: z.string(),
			product_name: z.string(),
			quantity: z.number().int(),
			unit_price: z.string(),
			line_total: z.string(),
			notes: z.string().nullable(),
		}),
	),
});

// ---- Presentation helpers ----

export function formatDraftSummary(draft: DraftOrder): string {
	const header = [
		`Draft ${draft.draftId}`,
		`Customer: ${draft.customer_id ?? "(not set yet)"}`,
		`Order date: ${draft.order_date ?? "(today UTC on submit)"}`,
		`Status: ${draft.status}`,
		`Expires: ${new Date(draft.expiresAt).toISOString()}`,
	].join("\n");

	if (draft.items.length === 0) {
		return `${header}\nItems: (none yet)`;
	}
	const itemLines = draft.items.map(
		(item) =>
			`- ${item.product_id} × ${item.quantity}${item.notes ? ` (${item.notes})` : ""}`,
	);
	return `${header}\nItems (${draft.items.length}):\n${itemLines.join("\n")}`;
}

// ---- Draft submission workflow ----

export class DraftValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DraftValidationError";
	}
}

export interface DraftReferenceDbClient {
	query(
		sql: string,
		params?: unknown[],
	): Promise<{ rows: ReadonlyArray<Record<string, unknown>> }>;
}

export type DraftReferenceInput = Pick<
	z.output<typeof AddToDraftInput>,
	"customer_id" | "item"
>;

export type DraftReferenceValidator = (input: DraftReferenceInput) => Promise<void>;

/**
 * Verify `customer_id` and `item.product_id` exist inside the caller's company
 * using a tenant-scoped Postgres client (forced RLS). Throws `DraftValidationError`
 * with clear next steps on missing or cross-company IDs so the draft is never modified.
 */
export async function validateDraftReferencesWithClient(
	client: DraftReferenceDbClient,
	orgId: string,
	input: DraftReferenceInput,
): Promise<void> {
	if (input.customer_id !== undefined) {
		const res = await client.query(
			`SELECT customer_id
			 FROM public.customers
			 WHERE org_id = $1 AND customer_id = $2
			 LIMIT 1`,
			[orgId, input.customer_id],
		);
		if (res.rows.length === 0) {
			throw new DraftValidationError(
				`Customer "${input.customer_id}" was not found for your company. Look up valid customer IDs (for example via list_orders or show_order_form) and call add_to_draft again. Your existing draft was not changed.`,
			);
		}
	}

	if (input.item !== undefined) {
		const res = await client.query(
			`SELECT product_id
			 FROM public.products
			 WHERE org_id = $1 AND product_id = $2
			 LIMIT 1`,
			[orgId, input.item.product_id],
		);
		if (res.rows.length === 0) {
			throw new DraftValidationError(
				`Product "${input.item.product_id}" was not found for your company. Look up valid product IDs with find_products (or show_order_form) and call add_to_draft again. Your existing draft was not changed.`,
			);
		}
	}
}

/**
 * Production helper routing draft reference checks through the tenant router
 * (`withTenantDb`, forced RLS) without touching Hyperdrive bindings in tool code.
 */
export async function validateDraftReferencesInTenantDb(
	ctx: TenantContext,
	env: TenantDatabaseBindings,
	input: DraftReferenceInput,
): Promise<void> {
	if (input.customer_id === undefined && input.item === undefined) {
		return;
	}
	await withTenantDb(ctx, env, (client) =>
		validateDraftReferencesWithClient(
			{
				query: async (sql, params) => {
					const res = await client.query(sql, params);
					return { rows: (res.rows ?? []) as Array<Record<string, unknown>> };
				},
			},
			ctx.orgId,
			input,
		),
	);
}

export interface SubmitDraftDependencies {
	stub: Pick<DurableObjectStub<UserState>, "viewDraft" | "clearDraft">;
	saveOrder: (input: z.output<typeof CreateOrderInput>) => Promise<CreateOrderResult>;
}

export interface SubmitDraftOutcome {
	order: CreateOrderResult;
	draftCleared: boolean;
}

/**
 * Validate the current draft against `CreateOrderInput`, save the order in Neon
 * using the existing `createOrder` logic, and clear the draft ONLY after saving.
 *
 * Guarantees:
 *   - Missing/invalid draft fields raise `DraftValidationError` without clearing.
 *   - Any Neon error propagates without calling `clearDraft()`, keeping the draft intact.
 *   - If `clearDraft()` fails AFTER Neon commits, the saved order is still returned
 *     with `draftCleared: false` so the caller knows not to submit a duplicate order.
 */
export async function submitDraftOrder(
	deps: SubmitDraftDependencies,
): Promise<SubmitDraftOutcome> {
	const draft = await deps.stub.viewDraft();
	if (!draft) {
		throw new DraftValidationError(
			"No active draft order found. Use add_to_draft to start an order first.",
		);
	}

	const parsed = CreateOrderInput.safeParse({
		customer_id: draft.customer_id ?? "",
		order_date: draft.order_date ?? undefined,
		status: draft.status,
		items: draft.items,
	});
	if (!parsed.success) {
		const details = parsed.error.issues
			.map((issue) => `${issue.path.join(".") || "draft"}: ${issue.message}`)
			.join("; ");
		throw new DraftValidationError(
			`Draft order is incomplete or invalid and was NOT submitted (${details}). Update it with add_to_draft and try again.`,
		);
	}

	// Neon write runs outside the Durable Object so no DO lock wraps network I/O.
	const order = await deps.saveOrder(parsed.data);

	let draftCleared = false;
	try {
		draftCleared = await deps.stub.clearDraft();
	} catch {
		draftCleared = false;
	}

	return { order, draftCleared };
}

/**
 * Production helper wiring `submitDraftOrder` to the existing tenant-scoped
 * `withTenantDb` + `createOrder` pipeline.
 */
export async function submitDraftToNeon(
	ctx: TenantContext,
	env: TenantDatabaseBindings,
	stub: Pick<DurableObjectStub<UserState>, "viewDraft" | "clearDraft">,
): Promise<SubmitDraftOutcome> {
	return submitDraftOrder({
		stub,
		saveOrder: (validOrder) =>
			withTenantDb(ctx, env, (client: QueryableDbClient) =>
				createOrder(client, ctx.orgId, validOrder, { manageTransaction: false }),
			),
	});
}
