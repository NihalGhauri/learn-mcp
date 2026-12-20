import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const SERVER_NAME = "learn-mcp-step-01";
const SERVER_VERSION = "0.1.0";

const GreetInput = z.object({
	name: z.string().min(1).describe("Name of the person to greet"),
});

const GreetOutput = z.object({
	message: z.string(),
});

const GetTimeInput = z.object({
	timezone: z
		.string()
		.min(1)
		.optional()
		.describe("IANA timezone name, such as Asia/Karachi. Defaults to UTC when omitted."),
});

const GetTimeOutput = z.object({
	timezone: z.string(),
	iso: z.string(),
	local: z.string(),
});

function createServer(): McpServer {
	const server = new McpServer({
		name: SERVER_NAME,
		version: SERVER_VERSION,
	});

	server.registerTool(
		"greet",
		{
			title: "Greet someone",
			description: "Return a friendly greeting that includes the name you pass in.",
			inputSchema: GreetInput,
			outputSchema: GreetOutput,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ name }) => {
			const message = `Hello, ${name}!`;
			return {
				content: [{ type: "text", text: message }],
				structuredContent: { message },
			};
		},
	);

	server.registerTool(
		"get_time",
		{
			title: "Get the current time",
			description: "Return the current time, in UTC or in an IANA timezone such as Asia/Karachi.",
			inputSchema: GetTimeInput,
			outputSchema: GetTimeOutput,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ timezone }) => {
			const tz = timezone ?? "UTC";
			try {
				const now = new Date();
				const local = new Intl.DateTimeFormat("en-US", {
					timeZone: tz,
					dateStyle: "full",
					timeStyle: "long",
				}).format(now);
				const output = { timezone: tz, iso: now.toISOString(), local };
				return {
					content: [
						{
							type: "text",
							text: `${local} (${tz}, UTC ${output.iso})`,
						},
					],
					structuredContent: output,
				};
			} catch {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Unknown timezone "${tz}". Use an IANA timezone name such as Asia/Karachi, or omit it to use UTC.`,
						},
					],
				};
			}
		},
	);

	return server;
}

// Created once at module level; the factory above builds a fresh server per request.
const handler = createMcpHandler(createServer);

export default {
	fetch(request, env, ctx) {
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler;
