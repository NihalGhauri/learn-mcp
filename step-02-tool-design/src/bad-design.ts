import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

// Deliberately bad version of create_note for the step 2 comparison. It is
// exported for study only and never registered by the deployed server.
export function registerBadNotesTool(server: McpServer) {
	server.registerTool(
		"notes",
		{
			// No description, no title and no annotations.
			inputSchema: z.object({
				title: z.string().optional(),
				content: z.string().optional(),
				category: z.string().optional(),
			}),
		},
		async (input) => {
			const id = crypto.randomUUID();
			await env.NOTES.put(
				`note:${id}`,
				JSON.stringify({
					id,
					title: input.title ?? "",
					content: input.content ?? "",
					category: input.category ?? "general",
					createdAt: new Date().toISOString(),
				}),
			);
			return { content: [{ type: "text", text: "ok" }] };
		},
	);
}
