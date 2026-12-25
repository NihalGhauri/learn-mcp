// Remote MCP server with Better Auth (OAuth 2.1 + CIMD + DCR), D1 (auth only),
// and Neon Postgres via node-postgres (pg) for business data.
// Step 06: Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security.

import { createMcpProtectedRequestHandler, requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import type { AuthInfo, CallToolResult } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { createAuth, getMemberRole, resolveBaseUrl } from "./auth.ts";
import { checkDatabaseConnection, forTenant } from "./db.ts";
import { renderConsentPage, renderSignInPage } from "./pages.ts";
import {
	AnswerBusinessQuestionInput,
	BUSINESS_QUESTIONS,
	CompareDesignsInput,
	createOrder,
	CreateOrderInput,
	CreateOrderStatusEnum,
	DescribeSchemaInput,
	describeSalesSchema,
	GetSalesSummaryInput,
	getSalesSummary,
	InvalidCursorError,
	ListOrdersInput,
	listOrders,
	OrderStatusEnum,
	OrderValidationError,
	runBusinessQuestion,
	SummaryGroupByEnum,
} from "./sales-queries.ts";

// ---- Constants ----

const SERVER_NAME = "learn-mcp-step-06";
const SERVER_VERSION = "0.1.0";

const READ_ONLY_ANNOTATIONS = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
};

const CREATE_ORDER_ANNOTATIONS = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: false,
	openWorldHint: false,
};

// ---- Authenticated caller context ----

export interface AuthenticatedUser {
	userId: string;
	orgId: string;
	role: string;
	clientId: string;
}

function getAuthenticatedUser(authInfo: AuthInfo | undefined): AuthenticatedUser {
	const extra = authInfo?.extra;
	const userId = typeof extra?.userId === "string" ? extra.userId : "";
	const orgId = typeof extra?.orgId === "string" ? extra.orgId : "";
	const role = typeof extra?.role === "string" ? extra.role : "";
	const clientId = authInfo?.clientId ?? "";
	if (!userId || !orgId || !role) {
		throw new Error("Missing verified user context on MCP request.");
	}
	return { userId, orgId, role, clientId };
}

// ---- Zod schemas ----

const CheckDatabaseInput = z.object({}).strict();

const CheckDatabaseOutput = z.object({
	connected: z.boolean(),
	database: z.string(),
	user: z.string(),
	serverVersion: z.string(),
});

const ListCompanyMembersInput = z.object({}).strict();

const ListCompanyMembersOutput = z.object({
	organizationId: z.string(),
	members: z.array(
		z.object({
			userId: z.string(),
			name: z.string(),
			email: z.string(),
			role: z.string(),
		}),
	),
	count: z.number().int(),
});

const DescribeSchemaOutput = z.object({
	organizationId: z.string(),
	tables: z.array(
		z.object({
			schema: z.string(),
			table: z.string(),
			columns: z.array(
				z.object({
					name: z.string(),
					dataType: z.string(),
					nullable: z.boolean(),
				}),
			),
			primaryKey: z.array(z.string()),
			foreignKeys: z.array(
				z.object({
					columns: z.array(z.string()),
					referencesTable: z.string(),
					referencesColumns: z.array(z.string()),
				}),
			),
		}),
	),
	companyRowCounts: z.record(z.string(), z.number().int()),
});

const AnswerBusinessQuestionOutput = z.object({
	organizationId: z.string(),
	question: z.string(),
	description: z.string(),
	rowCount: z.number().int(),
	rows: z.array(z.record(z.string(), z.unknown())),
});

const CompareDesignsOutput = z.object({
	organizationId: z.string(),
	question: z.string(),
	flatResults: z.array(z.record(z.string(), z.unknown())),
	normalizedResults: z.array(z.record(z.string(), z.unknown())),
	anomalies: z.array(z.string()),
});

const ListOrdersOutput = z.object({
	organizationId: z.string(),
	items: z.array(
		z.object({
			order_id: z.string(),
			order_date: z.string(),
			status: OrderStatusEnum,
			customer_id: z.string(),
			customer_name: z.string(),
			item_count: z.number().int(),
			order_total: z.string(),
		}),
	),
	pageInfo: z.object({
		limit: z.number().int(),
		hasMore: z.boolean(),
		nextCursor: z.string().nullable(),
	}),
	summary: z.object({
		returnedCount: z.number().int(),
		pageTotalRevenue: z.string(),
	}),
});

const GetSalesSummaryOutput = z.object({
	organizationId: z.string(),
	groupBy: SummaryGroupByEnum,
	description: z.string(),
	dateFrom: z.string().nullable(),
	dateTo: z.string().nullable(),
	rowCount: z.number().int(),
	totalRevenueShown: z.string(),
	rows: z.array(z.record(z.string(), z.unknown())),
});

const CreateOrderOutput = z.object({
	organizationId: z.string(),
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

// ---- Helpers ----

function errorResult(text: string): CallToolResult {
	return { isError: true, content: [{ type: "text", text }] };
}

/**
 * Extract only safe diagnostic metadata (error name and SQLSTATE/error code).
 * Never logs message bodies, row data, query parameters, SQL text, or URLs.
 */
function safeErrorSummary(error: unknown): { name: string; code?: string } {
	if (error && typeof error === "object") {
		const name = "name" in error && typeof error.name === "string" ? error.name : "UnknownError";
		const code =
			"code" in error && typeof error.code === "string" && /^[A-Z0-9_]{1,32}$/i.test(error.code)
				? error.code
				: undefined;
		return code ? { name, code } : { name };
	}
	return { name: typeof error };
}

// ---- MCP server factory (one fresh instance per verified request) ----

export function createMcpServer(user: AuthenticatedUser): McpServer {
	const { orgId, role } = user;
	const server = new McpServer({
		name: SERVER_NAME,
		version: SERVER_VERSION,
	});

	// Read-only tool: check_database
	// Verifies Neon Postgres connectivity using pg. Sales schema tools
	// (describe_schema, answer_business_question, compare_designs) follow next.
	server.registerTool(
		"check_database",
		{
			title: "Check database connection",
			description:
				"Verify that the server can connect to the Neon Postgres business database using a fixed read-only query. Use to confirm connectivity before querying sales data.",
			inputSchema: CheckDatabaseInput,
			outputSchema: CheckDatabaseOutput,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async () => {
			const connectionString = env.HYPERDRIVE?.connectionString;
			if (!connectionString?.trim()) {
				return errorResult(
					"HYPERDRIVE binding is not configured. Check cloudflare.config.ts (and CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE for local dev).",
				);
			}
			try {
				const status = await checkDatabaseConnection(connectionString);
				return {
					content: [
						{
							type: "text",
							text: `Connected to Postgres database "${status.database}" as "${status.user}" (server version ${status.serverVersion}).`,
						},
					],
					structuredContent: {
						connected: true,
						...status,
					},
				};
			} catch (error) {
				console.error("check_database: Postgres connection failed", safeErrorSummary(error));
				return errorResult(
					"Could not connect to Neon Postgres via Hyperdrive. Check the HYPERDRIVE binding and branch status.",
				);
			}
		},
	);

	// Read-only tool: describe_schema
	server.registerTool(
		"describe_schema",
		{
			title: "Describe sales database schema",
			description:
				"Return the tables, columns, primary keys, and foreign keys of the normalized 3NF sales database (plus row counts for the signed-in company). Note: staging.flat_sales is restricted to owner/migration scripts under least-privilege RLS.",
			inputSchema: DescribeSchemaInput,
			outputSchema: DescribeSchemaOutput,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async ({ include_staging }) => {
			const connectionString = env.HYPERDRIVE?.connectionString;
			if (!connectionString?.trim()) {
				return errorResult(
					"HYPERDRIVE binding is not configured. Check cloudflare.config.ts (and local Hyperdrive dev env var).",
				);
			}
			try {
				// staging.* is intentionally revoked from the least-privilege connector role.
				const schema = await forTenant({ orgId, connectionString }, (client) =>
					describeSalesSchema(client, orgId, false),
				);
				const summaryLines = schema.tables.map((t) => {
					const pk = t.primaryKey.length > 0 ? `PK(${t.primaryKey.join(", ")})` : "no PK";
					const fks = t.foreignKeys.map(
						(fk) =>
							`FK(${fk.columns.join(", ")}) -> ${fk.referencesTable}(${fk.referencesColumns.join(", ")})`,
					);
					const cols = t.columns.map((c) => `${c.name}:${c.dataType}`).join(", ");
					return `- ${t.schema}.${t.table} [${pk}${fks.length ? `; ${fks.join("; ")}` : ""}]: ${cols}`;
				});
				const countsLine = Object.entries(schema.companyRowCounts)
					.map(([tbl, cnt]) => `${tbl}=${cnt}`)
					.join(", ");
				const stagingNote = include_staging
					? "\n\nNote: staging.flat_sales is omitted because the least-privilege connector role has no access to the un-scoped staging schema."
					: "";
				return {
					content: [
						{
							type: "text",
							text: `Sales schema (${schema.tables.length} tables):\n${summaryLines.join("\n")}\n\nRow counts for your company (${orgId}): ${countsLine}.${stagingNote}`,
						},
					],
					structuredContent: {
						organizationId: orgId,
						...schema,
					},
				};
			} catch (error) {
				console.error("describe_schema: query failed", safeErrorSummary(error));
				return errorResult("Could not read the sales schema from Neon Postgres.");
			}
		},
	);

	// Read-only tool: answer_business_question
	server.registerTool(
		"answer_business_question",
		{
			title: "Answer a sales business question",
			description: `Run one of ten fixed, reviewed, parameterized SQL queries scoped to the signed-in company (${BUSINESS_QUESTIONS.join(", ")}). Use when the user asks about monthly revenue, top products, best customers, category or city totals, order statuses, repeat buyers, average order value, catalog price-change impact, or single-order customers. Never accepts raw SQL.`,
			inputSchema: AnswerBusinessQuestionInput,
			outputSchema: AnswerBusinessQuestionOutput,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async ({ question, limit }) => {
			const connectionString = env.HYPERDRIVE?.connectionString;
			if (!connectionString?.trim()) {
				return errorResult(
					"HYPERDRIVE binding is not configured. Check cloudflare.config.ts (and local Hyperdrive dev env var).",
				);
			}
			try {
				const result = await forTenant({ orgId, connectionString }, (client) =>
					runBusinessQuestion(client, orgId, question, limit),
				);
				const preview =
					result.rows.length === 0
						? "No rows found for your company. If you haven't copied the sample data into your company yet, run `npm run seed:company -- <YOUR_ORG_ID>`."
						: result.rows.map((row) => `- ${JSON.stringify(row)}`).join("\n");
				return {
					content: [
						{
							type: "text",
							text: `${result.question} — ${result.description}\nReturned ${result.rowCount} row(s):\n${preview}`,
						},
					],
					structuredContent: {
						organizationId: orgId,
						...result,
					},
				};
			} catch (error) {
				console.error("answer_business_question: query failed", safeErrorSummary(error));
				return errorResult("Could not run that business question against Neon Postgres.");
			}
		},
	);

	// Read-only tool: compare_designs
	// Under least-privilege RLS, the Worker's connector role (`stockroom_app`) cannot
	// read the un-scoped `staging.flat_sales` table (book lesson 19.10).
	server.registerTool(
		"compare_designs",
		{
			title: "Compare flat spreadsheet vs 3NF design",
			description:
				"Explains why staging.flat_sales is restricted to owner/migration scripts in Step 06 while least-privilege row-level security is active.",
			inputSchema: CompareDesignsInput,
			outputSchema: CompareDesignsOutput,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async ({ question }) => {
			return {
				content: [
					{
						type: "text",
						text: `Comparison "${question}" is unavailable at runtime: the least-privilege connector role (stockroom_app) has no access to the un-scoped staging.flat_sales table (lesson 19.10). Run \`node scripts/show-anomalies.ts\` locally with the owner role instead.`,
					},
				],
				structuredContent: {
					organizationId: orgId,
					question,
					flatResults: [],
					normalizedResults: [],
					anomalies: [
						"staging.flat_sales has no org_id and is intentionally revoked from stockroom_app under least-privilege RLS.",
					],
				},
			};
		},
	);

	// Read-only tool: list_orders (filtered + cursor-paginated, compact rows)
	server.registerTool(
		"list_orders",
		{
			title: "List company orders (paginated)",
			description:
				"List orders for the signed-in company with optional date_from/date_to, customer_id, product_id, and status filters, using keyset cursor pagination (newest first). Returns compact order summaries and pageInfo.nextCursor to fetch the next page.",
			inputSchema: ListOrdersInput,
			outputSchema: ListOrdersOutput,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async (input) => {
			const connectionString = env.HYPERDRIVE?.connectionString;
			if (!connectionString?.trim()) {
				return errorResult(
					"HYPERDRIVE binding is not configured. Check cloudflare.config.ts (and local Hyperdrive dev env var).",
				);
			}
			try {
				const result = await forTenant({ orgId, connectionString }, (client) =>
					listOrders(client, orgId, input),
				);
				const lines =
					result.items.length === 0
						? ["No matching orders found for your company."]
						: result.items.map(
								(o) =>
									`- ${o.order_id} (${o.order_date}, ${o.status}) — ${o.customer_name} [${o.customer_id}]: ${o.item_count} unit(s), $${o.order_total}`,
							);
				const footer = result.pageInfo.hasMore
					? `\nMore orders available. Pass cursor="${result.pageInfo.nextCursor}" for the next page.`
					: "\nEnd of results.";
				return {
					content: [
						{
							type: "text",
							text: `Orders returned: ${result.summary.returnedCount} (page total: $${result.summary.pageTotalRevenue})\n${lines.join("\n")}${footer}`,
						},
					],
					structuredContent: {
						organizationId: orgId,
						...result,
					},
				};
			} catch (error) {
				if (error instanceof InvalidCursorError) {
					return errorResult(error.message);
				}
				console.error("list_orders: query failed", safeErrorSummary(error));
				return errorResult("Could not list orders from Neon Postgres.");
			}
		},
	);

	// Read-only tool: get_sales_summary (reuses answer_business_question queries)
	server.registerTool(
		"get_sales_summary",
		{
			title: "Get sales summary",
			description:
				"Summarize sales revenue for the signed-in company grouped by month, product, or customer, with optional date_from/date_to filters and a row limit (1 to 25). Reuses the reviewed queries behind answer_business_question to stay compact for the model's context.",
			inputSchema: GetSalesSummaryInput,
			outputSchema: GetSalesSummaryOutput,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async (input) => {
			const connectionString = env.HYPERDRIVE?.connectionString;
			if (!connectionString?.trim()) {
				return errorResult(
					"HYPERDRIVE binding is not configured. Check cloudflare.config.ts (and local Hyperdrive dev env var).",
				);
			}
			try {
				const result = await forTenant({ orgId, connectionString }, (client) =>
					getSalesSummary(client, orgId, input),
				);
				const rangeLabel =
					result.dateFrom || result.dateTo
						? ` (${result.dateFrom ?? "start"} to ${result.dateTo ?? "latest"})`
						: "";
				const preview =
					result.rows.length === 0
						? "No matching sales rows found for your company."
						: result.rows.map((row) => `- ${JSON.stringify(row)}`).join("\n");
				return {
					content: [
						{
							type: "text",
							text: `Sales summary by ${result.groupBy}${rangeLabel} — ${result.description}\nShowing ${result.rowCount} row(s), revenue in shown rows: $${result.totalRevenueShown}\n${preview}`,
						},
					],
					structuredContent: {
						organizationId: orgId,
						...result,
					},
				};
			} catch (error) {
				console.error("get_sales_summary: query failed", safeErrorSummary(error));
				return errorResult("Could not load sales summary from Neon Postgres.");
			}
		},
	);

	// Write tool: create_order (strictly validated, single atomic tenant transaction)
	server.registerTool(
		"create_order",
		{
			title: "Create a sales order",
			description:
				"Create a new order and all its line items for the signed-in company in one atomic transaction. Always copies each product's current catalog_price into order_items.unit_price (caller-supplied prices are rejected). Returns the created order ID, line items, and computed total.",
			inputSchema: CreateOrderInput,
			outputSchema: CreateOrderOutput,
			annotations: CREATE_ORDER_ANNOTATIONS,
		},
		async (input) => {
			const connectionString = env.HYPERDRIVE?.connectionString;
			if (!connectionString?.trim()) {
				return errorResult(
					"HYPERDRIVE binding is not configured. Check cloudflare.config.ts (and local Hyperdrive dev env var).",
				);
			}
			try {
				const created = await forTenant({ orgId, connectionString }, (client) =>
					createOrder(client, orgId, input, { manageTransaction: false }),
				);
				const lines = created.items.map(
					(item) =>
						`- ${item.sku} (${item.product_name}) × ${item.quantity} @ $${item.unit_price} = $${item.line_total}`,
				);
				return {
					content: [
						{
							type: "text",
							text: `Created order ${created.order_id} for ${created.customer_name} [${created.customer_id}] on ${created.order_date} (${created.status}).\n${lines.join("\n")}\nTotal: $${created.order_total} (${created.item_count} unit(s)).`,
						},
					],
					structuredContent: {
						organizationId: orgId,
						...created,
					},
				};
			} catch (error) {
				if (error instanceof OrderValidationError) {
					return errorResult(error.message);
				}
				console.error("create_order: transaction failed", safeErrorSummary(error));
				return errorResult(
					"Could not create the order — the transaction was rolled back and no rows were saved. Verify the inputs and try again.",
				);
			}
		},
	);

	// Admin-only tool: list_company_members (auth data stays in D1)
	server.registerTool(
		"list_company_members",
		{
			title: "List company members",
			description: "List all members of the active company (tenant). Restricted to company admins.",
			inputSchema: ListCompanyMembersInput,
			outputSchema: ListCompanyMembersOutput,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async () => {
			if (role !== "admin" && role !== "owner") {
				return errorResult("Forbidden (403): Only company admins can list company members.");
			}

			try {
				const result = await env.AUTH_DB.prepare(
					`SELECT m."userId", u."name", u."email", m."role"
					 FROM "member" m
					 INNER JOIN "user" u ON u."id" = m."userId"
					 WHERE m."organizationId" = ?
					 ORDER BY m."createdAt" ASC`,
				)
					.bind(orgId)
					.all<{ userId: string; name: string; email: string; role: string }>();

				const members = result.results;
				const text =
					members.length === 0
						? "No members found for this company."
						: `Company members (${members.length}):\n${members
								.map((m) => `- ${m.name} (${m.email}) — role: ${m.role}`)
								.join("\n")}`;

				return {
					content: [{ type: "text", text }],
					structuredContent: {
						organizationId: orgId,
						members,
						count: members.length,
					},
				};
			} catch (error) {
				console.error("list_company_members: D1 query failed", safeErrorSummary(error));
				return errorResult("Could not load company members. Try again in a moment.");
			}
		},
	);

	return server;
}

// ---- Module-level stateless MCP handler ----

const configuredBaseURL = resolveBaseUrl(env);
const configuredHostname = new URL(configuredBaseURL).hostname;

const ALLOWED_ORIGIN_HOSTNAMES = Array.from(
	new Set([
		configuredHostname,
		"localhost",
		"127.0.0.1",
		"claude.ai",
		"www.claude.ai",
		"chatgpt.com",
		"chat.openai.com",
	]),
);

const mcpHandler = createMcpHandler(
	({ authInfo }) => createMcpServer(getAuthenticatedUser(authInfo)),
	{
		route: "/mcp",
		allowedOriginHostnames: ALLOWED_ORIGIN_HOSTNAMES,
		corsOptions: {
			origin: "*",
			headers:
				"Content-Type, Accept, Authorization, DPoP, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
			methods: "GET, POST, DELETE, OPTIONS",
			exposeHeaders: "mcp-session-id, WWW-Authenticate",
			maxAge: 86400,
		},
	},
);

const moduleAuth = createAuth(env);

function buildProtectedMcpHandler(auth: ReturnType<typeof createAuth>, baseURL: string) {
	return requireMcpAuth(
		auth,
		async (request, claims) => {
			const userId = typeof claims.sub === "string" ? claims.sub : "";
			const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
			const clientId = typeof claims.azp === "string" ? claims.azp : "";

			if (!userId || !orgId) {
				return Response.json(
					{
						jsonrpc: "2.0",
						error: {
							code: -32000,
							message: "Forbidden: access token is missing required user or organization claims.",
						},
						id: null,
					},
					{ status: 403 },
				);
			}

			// Always look up the user's current role in D1 on every request.
			const role = await getMemberRole(env.AUTH_DB, orgId, userId);
			if (!role) {
				return Response.json(
					{
						jsonrpc: "2.0",
						error: {
							code: -32000,
							message: "Forbidden: user is no longer a member of the authorized company.",
						},
						id: null,
					},
					{ status: 403 },
				);
			}

			const authInfo: AuthInfo = {
				token: request.headers.get("Authorization")?.replace(/^(?:Bearer|DPoP)\s+/i, "") ?? "",
				clientId,
				scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
				expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
				resource: new URL(`${baseURL}/mcp`),
				extra: { userId, orgId, role },
			};

			return mcpHandler.fetch(request, { authInfo });
		},
		{
			resource: `${baseURL}/mcp`,
			issuer: `${baseURL}/api/auth`,
		},
	);
}

const moduleProtectedMcpHandler = buildProtectedMcpHandler(moduleAuth, configuredBaseURL);

/**
 * Reuse module-level auth when BETTER_AUTH_URL already matches the request origin.
 * If BETTER_AUTH_URL is missing or accidentally left at localhost on a deployed
 * Worker, build an origin-scoped auth instance so discovery never leaks localhost.
 */
function getRuntimeHandlers(requestUrl: URL) {
	const baseURL = resolveBaseUrl(env, requestUrl.origin);
	if (baseURL === configuredBaseURL) {
		return {
			baseURL: configuredBaseURL,
			auth: moduleAuth,
			protectedMcpHandler: moduleProtectedMcpHandler,
		};
	}
	const auth = createAuth(env, baseURL);
	return {
		baseURL,
		auth,
		protectedMcpHandler: buildProtectedMcpHandler(auth, baseURL),
	};
}

function applyCorsHeaders(response: Response): Response {
	const headers = new Headers(response.headers);
	if (!headers.has("Access-Control-Allow-Origin")) {
		headers.set("Access-Control-Allow-Origin", "*");
	}
	headers.set("Access-Control-Allow-Methods", "GET, HEAD, POST, DELETE, OPTIONS");
	headers.set(
		"Access-Control-Allow-Headers",
		"Content-Type, Accept, Authorization, DPoP, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
	);
	headers.set("Access-Control-Expose-Headers", "mcp-session-id, WWW-Authenticate");
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

function handlePreflight(): Response {
	return new Response(null, {
		status: 204,
		headers: {
			"Access-Control-Allow-Origin": "*",
			"Access-Control-Allow-Methods": "GET, HEAD, POST, DELETE, OPTIONS",
			"Access-Control-Allow-Headers":
				"Content-Type, Accept, Authorization, DPoP, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
			"Access-Control-Expose-Headers": "mcp-session-id, WWW-Authenticate",
			"Access-Control-Max-Age": "86400",
		},
	});
}

// Re-export for optional reuse in tests
export { createMcpProtectedRequestHandler };

/**
 * Rewrite root well-known OAuth AS / OIDC discovery paths to Better Auth's
 * `/api/auth`-scoped discovery paths so both RFC 8414 root and path-aware
 * clients (Claude, ChatGPT, MCP Inspector) succeed.
 */
async function handleWellKnownAlias(
	auth: ReturnType<typeof createAuth>,
	request: Request,
	targetPathname: string,
): Promise<Response> {
	const rewrittenUrl = new URL(request.url);
	rewrittenUrl.pathname = targetPathname;
	const rewrittenRequest = new Request(rewrittenUrl.toString(), {
		method: request.method,
		headers: request.headers,
	});
	const response = await auth.handler(rewrittenRequest);
	return applyCorsHeaders(response);
}

// ---- Main Worker fetch handler ----

export default {
	async fetch(request) {
		const url = new URL(request.url);
		const { pathname } = url;

		if (request.method === "OPTIONS") {
			return handlePreflight();
		}

		const { baseURL, auth, protectedMcpHandler } = getRuntimeHandlers(url);

		// Friendly status document on the root URL
		if (pathname === "/") {
			return applyCorsHeaders(
				Response.json({
					name: SERVER_NAME,
					version: SERVER_VERSION,
					status: "ok",
					mcp_endpoint: `${baseURL}/mcp`,
					protected_resource_metadata: `${baseURL}/.well-known/oauth-protected-resource/mcp`,
					authorization_server_metadata: `${baseURL}/.well-known/oauth-authorization-server/api/auth`,
				}),
			);
		}

		// RFC 9728 Protected Resource Metadata
		if (
			pathname === "/.well-known/oauth-protected-resource" ||
			pathname === "/.well-known/oauth-protected-resource/mcp"
		) {
			return applyCorsHeaders(await auth.handler(request));
		}

		// RFC 8414 Authorization Server Metadata & OIDC Discovery (path-aware + root aliases)
		if (
			pathname === "/.well-known/oauth-authorization-server/api/auth" ||
			pathname === "/api/auth/.well-known/oauth-authorization-server" ||
			pathname === "/api/auth/.well-known/openid-configuration"
		) {
			return applyCorsHeaders(await auth.handler(request));
		}

		if (pathname === "/.well-known/oauth-authorization-server") {
			return handleWellKnownAlias(
				auth,
				request,
				"/.well-known/oauth-authorization-server/api/auth",
			);
		}

		if (pathname === "/.well-known/openid-configuration") {
			return handleWellKnownAlias(auth, request, "/api/auth/.well-known/openid-configuration");
		}

		// All Better Auth endpoints (authorize, token, register, jwks, sign-in, sign-up, consent, org)
		if (pathname.startsWith("/api/auth/")) {
			return applyCorsHeaders(await auth.handler(request));
		}

		// User-facing HTML pages for OAuth login and consent
		if (pathname === "/sign-in") {
			return renderSignInPage(request);
		}

		if (pathname === "/consent") {
			return renderConsentPage(request);
		}

		// Protected MCP endpoint (requires valid audience-bound OAuth access token)
		if (pathname === "/mcp") {
			const response = await protectedMcpHandler(request);
			return applyCorsHeaders(response);
		}

		return applyCorsHeaders(Response.json({ error: "Not Found" }, { status: 404 }));
	},
} satisfies ExportedHandler;
