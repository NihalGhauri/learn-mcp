import { exports } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import { z } from "zod";

const ENDPOINT = "http://localhost/mcp";
const PROTOCOL_VERSION = "2026-07-28";

const ListToolsResult = z.object({
	result: z.object({
		tools: z.array(
			z.object({
				name: z.string(),
				title: z.string(),
				annotations: z.object({
					readOnlyHint: z.boolean(),
					destructiveHint: z.boolean(),
					idempotentHint: z.boolean(),
					openWorldHint: z.boolean(),
				}),
			}),
		),
	}),
});

const NoteSchema = z.object({
	id: z.uuid(),
	title: z.string(),
	content: z.string(),
	category: z.enum(["general", "sales", "support", "follow-up"]),
	createdAt: z.string(),
});

const CreateNoteResult = z.object({
	result: z.object({
		content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
		structuredContent: z.object({ note: NoteSchema }),
	}),
});

const GetNoteResult = z.object({
	result: z.object({
		structuredContent: z.object({ note: NoteSchema }),
	}),
});

const ListNotesResult = z.object({
	result: z.object({
		structuredContent: z.object({
			notes: z.array(
				z.object({
					id: z.uuid(),
					title: z.string(),
					category: z.enum(["general", "sales", "support", "follow-up"]),
					createdAt: z.string(),
					preview: z.string(),
				}),
			),
			count: z.number().int(),
		}),
	}),
});

const DeleteNoteResult = z.object({
	result: z.object({
		structuredContent: z.object({
			deleted: z.object({ id: z.uuid(), title: z.string() }),
		}),
	}),
});

const ErrorResult = z.object({
	result: z.object({
		isError: z.literal(true),
		content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
	}),
});

type ToolArguments = {
	id?: string;
	title?: string;
	content?: string;
	category?: string;
	limit?: number;
};

type RpcParams = {
	name?: string;
	arguments?: ToolArguments;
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

function callTool<T extends z.ZodType>(
	schema: T,
	name: string,
	args: ToolArguments,
	id = 1,
): Promise<z.output<T>> {
	return rpc(schema, "tools/call", { name, arguments: args }, { "mcp-name": name }, id);
}

it("lists the notes tools at /mcp", async () => {
	const list = await rpc(ListToolsResult, "tools/list", {});
	const tools = list.result.tools.map((tool) => tool.name);
	expect(tools).toEqual(["list_notes", "get_note", "create_note", "delete_note"]);

	const annotations = Object.fromEntries(
		list.result.tools.map((tool) => [tool.name, tool.annotations]),
	);
	expect(annotations.list_notes).toMatchObject({ readOnlyHint: true, destructiveHint: false });
	expect(annotations.get_note).toMatchObject({ readOnlyHint: true, destructiveHint: false });
	expect(annotations.create_note).toMatchObject({ readOnlyHint: false, destructiveHint: false });
	expect(annotations.delete_note).toMatchObject({ readOnlyHint: false, destructiveHint: true });
});

it("creates, lists, reads and deletes a note in KV", async () => {
	const created = await callTool(CreateNoteResult, "create_note", {
		title: "Called Ali at Karachi Foods",
		content: "Wants a price list on Friday.",
		category: "sales",
	});
	const note = created.result.structuredContent.note;
	expect(note.title).toBe("Called Ali at Karachi Foods");
	expect(created.result.content[0]?.text).toContain("Called Ali at Karachi Foods");

	const listed = await callTool(ListNotesResult, "list_notes", { category: "sales" }, 2);
	expect(listed.result.structuredContent.notes.map((item) => item.id)).toContain(note.id);

	const fetched = await callTool(GetNoteResult, "get_note", { id: note.id }, 3);
	expect(fetched.result.structuredContent.note.content).toBe("Wants a price list on Friday.");

	const deleted = await callTool(DeleteNoteResult, "delete_note", { id: note.id }, 4);
	expect(deleted.result.structuredContent.deleted).toEqual({
		id: note.id,
		title: note.title,
	});

	const missing = await callTool(ErrorResult, "get_note", { id: note.id }, 5);
	expect(missing.result.content[0]?.text).toContain("was not found");
});

it("returns a recoverable error for an unknown note", async () => {
	const missing = await callTool(
		ErrorResult,
		"delete_note",
		{ id: "00000000-0000-4000-8000-000000000000" },
		1,
	);
	expect(missing.result.content[0]?.text).toContain("list_notes");
});

it("returns recoverable errors for invalid input instead of throwing", async () => {
	const badNote = await callTool(
		ErrorResult,
		"create_note",
		{ title: "", content: "Body", category: "urgent" },
		1,
	);
	const badNoteText = badNote.result.content[0]?.text ?? "";
	expect(badNoteText).toContain("Input validation error");
	expect(badNoteText).toContain("title");
	expect(badNoteText).toContain("follow-up");

	const badId = await callTool(ErrorResult, "get_note", { id: "not-a-uuid" }, 2);
	expect(badId.result.content[0]?.text).toContain("id");
});

it("keeps 20 concurrent note creations separate", async () => {
	const created = await Promise.all(
		Array.from({ length: 20 }, (_, index) =>
			callTool(
				CreateNoteResult,
				"create_note",
				{ title: `Note ${index + 1}`, content: `Body ${index + 1}` },
				index + 1,
			),
		),
	);

	const ids = created.map((response) => response.result.structuredContent.note.id);
	expect(new Set(ids).size).toBe(20);

	const listed = await callTool(ListNotesResult, "list_notes", { limit: 50 }, 21);
	expect(listed.result.structuredContent.count).toBeGreaterThanOrEqual(20);

	await Promise.all(
		ids.map((id, index) => callTool(DeleteNoteResult, "delete_note", { id }, 22 + index)),
	);
});

it("lists notes newest first and filters by category", async () => {
	const seeds = [
		{ title: "General one", category: "general" },
		{ title: "Support one", category: "support" },
		{ title: "General two", category: "general" },
		{ title: "Support two", category: "support" },
	] as const;
	const created: Array<{ id: string; title: string }> = [];
	for (const [index, seed] of seeds.entries()) {
		const response = await callTool(
			CreateNoteResult,
			"create_note",
			{ title: seed.title, content: `Content for ${seed.title}.`, category: seed.category },
			index + 1,
		);
		const note = response.result.structuredContent.note;
		created.push({ id: note.id, title: note.title });
		if (index < seeds.length - 1) {
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 10);
			});
		}
	}

	const all = await callTool(ListNotesResult, "list_notes", {}, 10);
	expect(all.result.structuredContent.notes.map((note) => note.title)).toEqual([
		"Support two",
		"General two",
		"Support one",
		"General one",
	]);

	const support = await callTool(ListNotesResult, "list_notes", { category: "support" }, 11);
	expect(support.result.structuredContent.notes.map((note) => note.title)).toEqual([
		"Support two",
		"Support one",
	]);

	const general = await callTool(ListNotesResult, "list_notes", { category: "general" }, 12);
	expect(general.result.structuredContent.notes.map((note) => note.title)).toEqual([
		"General two",
		"General one",
	]);

	await Promise.all(
		created.map((note, index) =>
			callTool(DeleteNoteResult, "delete_note", { id: note.id }, 13 + index),
		),
	);
});
