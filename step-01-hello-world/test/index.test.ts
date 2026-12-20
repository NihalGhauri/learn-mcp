import { exports } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import { z } from "zod";

const ENDPOINT = "http://localhost/mcp";
const PROTOCOL_VERSION = "2026-07-28";

const ListResult = z.object({
	result: z.object({
		tools: z.array(z.object({ name: z.string() })),
	}),
});

const CallResult = z.object({
	result: z.object({
		structuredContent: z.object({ message: z.string() }),
	}),
});

type RpcParams = {
	name?: string;
	arguments?: { name: string };
};

function meta() {
	return {
		"io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
		"io.modelcontextprotocol/clientCapabilities": {},
		"io.modelcontextprotocol/clientInfo": {
			name: "test-client",
			version: "0.1.0",
		},
	};
}

async function rpc<T extends z.ZodType>(
	schema: T,
	method: string,
	params: RpcParams,
	extraHeaders: Record<string, string> = {},
	id = 1,
): Promise<z.output<T>> {
	const response = await exports.default.fetch(
		new Request(ENDPOINT, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				host: "localhost",
				"mcp-protocol-version": PROTOCOL_VERSION,
				"mcp-method": method,
				...extraHeaders,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id,
				method,
				params: { ...params, _meta: meta() },
			}),
		}),
	);
	expect(response.status).toBe(200);
	const body: unknown = await response.json();
	return schema.parse(body);
}

it("lists and calls the tools at /mcp", async () => {
	const list = await rpc(ListResult, "tools/list", {});
	const tools = list.result.tools.map((tool) => tool.name);
	expect(tools).toEqual(["greet", "get_time"]);

	const call = await rpc(
		CallResult,
		"tools/call",
		{ name: "greet", arguments: { name: "Ada" } },
		{ "mcp-name": "greet" },
	);
	expect(call.result.structuredContent).toEqual({ message: "Hello, Ada!" });
});

it("keeps 20 concurrent greet calls separate", async () => {
	const names = Array.from({ length: 20 }, (_, index) => `User ${index + 1}`);

	const responses = await Promise.all(
		names.map((name, index) =>
			rpc(
				CallResult,
				"tools/call",
				{ name: "greet", arguments: { name } },
				{ "mcp-name": "greet" },
				index + 1,
			),
		),
	);

	for (const [index, response] of responses.entries()) {
		expect(response.result.structuredContent).toEqual({
			message: `Hello, ${names[index]}!`,
		});
	}
});
