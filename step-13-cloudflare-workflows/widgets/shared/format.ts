import type { ToolResultPayload } from "./use-mcp-widget.ts";

/**
 * Safely parse a numeric string or number for currency formatting.
 */
export function formatCurrency(raw: string | number): string {
	const value = typeof raw === "number" ? raw : Number.parseFloat(raw);
	if (!Number.isFinite(value)) {
		return typeof raw === "string" ? raw : "$0.00";
	}
	return new Intl.NumberFormat("en-US", {
		style: "currency",
		currency: "USD",
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	}).format(value);
}

/**
 * Extract plain-text error or fallback text from an MCP CallToolResult.
 */
export function extractTextContent(result: ToolResultPayload | null): string {
	if (!result?.content) {
		return "";
	}
	for (const block of result.content) {
		if (block.type === "text" && typeof block.text === "string") {
			return block.text;
		}
	}
	return "";
}

/**
 * Extract typed structured data from an MCP CallToolResult portably across hosts.
 * Prefers `structuredContent` and falls back to JSON inside the first text block.
 */
export function extractStructuredData<T>(
	result: ToolResultPayload | null,
	isValid: (value: unknown) => value is T,
): { ok: true; data: T } | { ok: false; error: string } {
	if (!result) {
		return { ok: false, error: "Waiting for tool result." };
	}
	if (result.isError) {
		return {
			ok: false,
			error: extractTextContent(result) || "The server returned an error for this request.",
		};
	}

	if (result.structuredContent !== undefined) {
		if (isValid(result.structuredContent)) {
			return { ok: true, data: result.structuredContent };
		}
		return { ok: false, error: "Received unexpected structured data from the server." };
	}

	const text = extractTextContent(result).trim();
	if (!text) {
		return { ok: false, error: "The server returned an empty response." };
	}
	try {
		const parsed: unknown = JSON.parse(text);
		if (isValid(parsed)) {
			return { ok: true, data: parsed };
		}
		return { ok: false, error: "Tool response did not match the expected widget format." };
	} catch {
		return {
			ok: false,
			error: "Could not read structured data from this response (it may have been truncated by the host).",
		};
	}
}
