// Split markdown/plain-text policy documents into one passage per numbered rule,
// keeping each rule's exact 1-based line number for verifiable citations.

export const MAX_POLICY_RULES = 50;
export const MAX_POLICY_CONTENT_BYTES = 20_000;

export interface ParsedPassage {
	line: number;
	content: string;
}

export interface ParsedPolicyDocument {
	title: string;
	passages: ParsedPassage[];
}

const RULE_LINE_RE = /^\s*(\d+)\.\s+(.+)$/;
const HEADING_RE = /^\s*#\s+(.+)$/;

export function parsePolicyDocument(rawContent: string, fallbackTitle: string): ParsedPolicyDocument {
	const byteLength = new TextEncoder().encode(rawContent).byteLength;
	if (byteLength > MAX_POLICY_CONTENT_BYTES) {
		throw new Error(
			`Policy document is too large (${byteLength} bytes; max ${MAX_POLICY_CONTENT_BYTES} bytes).`,
		);
	}

	const lines = rawContent.split(/\r?\n/);
	let title = fallbackTitle.trim() || "Sales Policy";
	const passages: ParsedPassage[] = [];

	for (let i = 0; i < lines.length; i += 1) {
		const rawLine = lines[i];
		const lineNumber = i + 1;

		const headingMatch = HEADING_RE.exec(rawLine);
		if (headingMatch && passages.length === 0) {
			title = headingMatch[1].trim();
			continue;
		}

		const ruleMatch = RULE_LINE_RE.exec(rawLine);
		if (ruleMatch) {
			const content = ruleMatch[2].trim();
			if (content.length > 0) {
				passages.push({ line: lineNumber, content });
			}
		}
	}

	if (passages.length === 0) {
		throw new Error(
			`Policy document "${title}" contains no numbered rules (expected lines like "1. Rule text.").`,
		);
	}
	if (passages.length > MAX_POLICY_RULES) {
		throw new Error(
			`Policy document "${title}" has ${passages.length} rules (max ${MAX_POLICY_RULES}).`,
		);
	}

	return { title, passages };
}
