// Production-ready HTML pages for the Better Auth OAuth 2.1 flow:
// - /sign-in: Email/password sign-in, account creation, strength meter,
//   password toggle, OAuth client badge, and signed-in account view.
// - /consent: Client-to-server connection header, workspace selection,
//   account switcher, clear permission cards, and approve/deny actions.
//
// Security:
// - Per-request cryptographic CSP nonce for scripts (no unsafe-inline scripts)
// - Zero innerHTML interpolation of query params or API data (DOM + textContent only)
// - X-Frame-Options: DENY, Referrer-Policy: no-referrer, Cache-Control: no-store

function createNonce(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return btoa(String.fromCharCode(...bytes));
}

function htmlResponse(html: string, nonce: string): Response {
	return new Response(html, {
		status: 200,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			"X-Frame-Options": "DENY",
			"Referrer-Policy": "no-referrer",
			"Content-Security-Policy": [
				"default-src 'none'",
				`script-src 'nonce-${nonce}'`,
				"style-src 'unsafe-inline'",
				"connect-src 'self'",
				"base-uri 'none'",
				"form-action 'self'",
				"frame-ancestors 'none'",
			].join("; "),
		},
	});
}

const BRAND_MARK_SVG = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
	<rect x="3" y="4" width="18" height="16" rx="4" stroke="currentColor" stroke-width="2"/>
	<path d="M8 9.5h8M8 13h5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
	<circle cx="16.5" cy="13.5" r="1.5" fill="currentColor"/>
</svg>`;

const SHARED_STYLES = `
:root {
	color-scheme: light dark;
	--bg: #f6f7fb;
	--bg-glow-1: rgba(37, 99, 235, 0.09);
	--bg-glow-2: rgba(99, 102, 241, 0.07);
	--surface: #ffffff;
	--surface-subtle: #f8fafc;
	--surface-hover: #f1f5f9;
	--border: #e2e8f0;
	--border-strong: #cbd5e1;
	--text: #0f172a;
	--text-secondary: #475569;
	--text-muted: #64748b;
	--primary: #2563eb;
	--primary-hover: #1d4ed8;
	--primary-ring: rgba(37, 99, 235, 0.22);
	--primary-soft: rgba(37, 99, 235, 0.08);
	--primary-soft-text: #1d4ed8;
	--danger-bg: #fef2f2;
	--danger-border: #fecaca;
	--danger-text: #991b1b;
	--success-bg: #f0fdf4;
	--success-border: #bbf7d0;
	--success-text: #166534;
	--warn: #d97706;
	--ok: #16a34a;
	--weak: #dc2626;
	--shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 12px 32px -8px rgba(15, 23, 42, 0.08), 0 28px 60px -20px rgba(15, 23, 42, 0.06);
	font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}

@media (prefers-color-scheme: dark) {
	:root {
		--bg: #0b1120;
		--bg-glow-1: rgba(59, 130, 246, 0.16);
		--bg-glow-2: rgba(99, 102, 241, 0.12);
		--surface: #111827;
		--surface-subtle: #0f172a;
		--surface-hover: #1f2937;
		--border: #1e293b;
		--border-strong: #334155;
		--text: #f8fafc;
		--text-secondary: #cbd5e1;
		--text-muted: #94a3b8;
		--primary: #3b82f6;
		--primary-hover: #2563eb;
		--primary-ring: rgba(59, 130, 246, 0.35);
		--primary-soft: rgba(59, 130, 246, 0.14);
		--primary-soft-text: #93c5fd;
		--danger-bg: rgba(127, 29, 29, 0.28);
		--danger-border: rgba(248, 113, 113, 0.35);
		--danger-text: #fecaca;
		--success-bg: rgba(20, 83, 45, 0.3);
		--success-border: rgba(74, 222, 128, 0.32);
		--success-text: #bbf7d0;
		--shadow: 0 1px 0 rgba(255, 255, 255, 0.04) inset, 0 20px 50px -12px rgba(0, 0, 0, 0.65);
	}
}

*, *::before, *::after {
	box-sizing: border-box;
}

body {
	margin: 0;
	min-height: 100vh;
	min-height: 100dvh;
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	padding: 1.5rem 1rem;
	color: var(--text);
	background-color: var(--bg);
	background-image:
		radial-gradient(640px 380px at 15% -5%, var(--bg-glow-1), transparent 70%),
		radial-gradient(560px 360px at 90% 105%, var(--bg-glow-2), transparent 70%);
	-webkit-font-smoothing: antialiased;
	text-rendering: optimizeLegibility;
}

.shell {
	width: 100%;
	max-width: 440px;
	display: flex;
	flex-direction: column;
	gap: 1rem;
}

.card {
	background: var(--surface);
	border: 1px solid var(--border);
	border-radius: 16px;
	padding: 2rem;
	box-shadow: var(--shadow);
	animation: cardIn 220ms cubic-bezier(0.16, 1, 0.3, 1);
}

@keyframes cardIn {
	from { opacity: 0; transform: translateY(8px) scale(0.99); }
	to { opacity: 1; transform: translateY(0) scale(1); }
}

@keyframes spin {
	to { transform: rotate(360deg); }
}

@keyframes shake {
	0%, 100% { transform: translateX(0); }
	25% { transform: translateX(-4px); }
	75% { transform: translateX(4px); }
}

@media (prefers-reduced-motion: reduce) {
	.card, .alert.show, .spinner, .tab-indicator { animation: none !important; transition: none !important; }
}

.brand {
	display: flex;
	align-items: center;
	gap: 0.625rem;
	margin-bottom: 1.25rem;
}

.brand-icon {
	width: 38px;
	height: 38px;
	border-radius: 10px;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	background: linear-gradient(135deg, #2563eb 0%, #4f46e5 100%);
	color: #ffffff;
	box-shadow: 0 4px 12px rgba(37, 99, 235, 0.28);
	flex-shrink: 0;
}

.brand-meta {
	display: flex;
	flex-direction: column;
	min-width: 0;
}

.brand-name {
	font-size: 0.95rem;
	font-weight: 700;
	letter-spacing: -0.01em;
	line-height: 1.2;
}

.brand-sub {
	font-size: 0.78rem;
	color: var(--text-muted);
	line-height: 1.25;
}

h1 {
	margin: 0 0 0.375rem;
	font-size: 1.4rem;
	font-weight: 700;
	letter-spacing: -0.02em;
	line-height: 1.25;
}

.subtitle {
	margin: 0 0 1.25rem;
	color: var(--text-secondary);
	font-size: 0.9rem;
	line-height: 1.5;
}

.client-pill {
	display: none;
	align-items: center;
	gap: 0.5rem;
	padding: 0.55rem 0.75rem;
	margin-bottom: 1.125rem;
	border-radius: 10px;
	background: var(--primary-soft);
	border: 1px solid rgba(37, 99, 235, 0.16);
	color: var(--primary-soft-text);
	font-size: 0.82rem;
	line-height: 1.35;
}

.client-pill.show { display: flex; }
.client-pill svg { flex-shrink: 0; }
.client-pill-text { min-width: 0; word-break: break-word; }
.client-pill strong { font-weight: 600; }

.segmented {
	position: relative;
	display: grid;
	grid-template-columns: 1fr 1fr;
	padding: 4px;
	margin-bottom: 1.25rem;
	border-radius: 10px;
	background: var(--surface-subtle);
	border: 1px solid var(--border);
}

.tab-indicator {
	position: absolute;
	top: 4px;
	bottom: 4px;
	left: 4px;
	width: calc(50% - 4px);
	border-radius: 7px;
	background: var(--surface);
	border: 1px solid var(--border);
	box-shadow: 0 1px 2px rgba(15, 23, 42, 0.06);
	transition: transform 180ms cubic-bezier(0.16, 1, 0.3, 1);
	pointer-events: none;
}

.segmented[data-mode="signup"] .tab-indicator {
	transform: translateX(100%);
}

.tab {
	position: relative;
	z-index: 1;
	background: transparent;
	border: none;
	padding: 0.5rem 0.75rem;
	font-size: 0.875rem;
	font-weight: 600;
	color: var(--text-muted);
	cursor: pointer;
	border-radius: 7px;
	transition: color 150ms ease;
	font-family: inherit;
}

.tab[aria-selected="true"] { color: var(--text); }
.tab:focus-visible { outline: 2px solid var(--primary); outline-offset: 1px; }

.alert {
	display: none;
	align-items: flex-start;
	gap: 0.55rem;
	margin-bottom: 1rem;
	padding: 0.7rem 0.85rem;
	border-radius: 10px;
	font-size: 0.85rem;
	line-height: 1.45;
	border: 1px solid transparent;
}

.alert.show { display: flex; }
.alert svg { flex-shrink: 0; margin-top: 0.1rem; }

.alert-error {
	background: var(--danger-bg);
	border-color: var(--danger-border);
	color: var(--danger-text);
}

.alert-error.show { animation: shake 220ms ease-out; }

.alert-success {
	background: var(--success-bg);
	border-color: var(--success-border);
	color: var(--success-text);
}

.field { margin-bottom: 1rem; }

label {
	display: block;
	font-size: 0.83rem;
	font-weight: 600;
	color: var(--text);
	margin-bottom: 0.4rem;
}

.input-wrap {
	position: relative;
	display: flex;
	align-items: center;
}

input, select {
	width: 100%;
	padding: 0.65rem 0.8rem;
	font-size: 0.925rem;
	font-family: inherit;
	color: var(--text);
	background: var(--surface);
	border: 1px solid var(--border-strong);
	border-radius: 10px;
	transition: border-color 140ms ease, box-shadow 140ms ease, background-color 140ms ease;
	appearance: none;
}

select {
	padding-right: 2.25rem;
	cursor: pointer;
	background-image: linear-gradient(45deg, transparent 50%, var(--text-muted) 50%), linear-gradient(135deg, var(--text-muted) 50%, transparent 50%);
	background-position: calc(100% - 16px) 50%, calc(100% - 11px) 50%;
	background-size: 5px 5px, 5px 5px;
	background-repeat: no-repeat;
}

input::placeholder { color: var(--text-muted); opacity: 0.75; }

input:focus, select:focus {
	outline: none;
	border-color: var(--primary);
	box-shadow: 0 0 0 3px var(--primary-ring);
}

input[aria-invalid="true"] {
	border-color: var(--weak);
}

.input-wrap input.has-toggle { padding-right: 2.75rem; }

.pw-toggle {
	position: absolute;
	right: 0.35rem;
	width: 32px;
	height: 32px;
	border: none;
	border-radius: 7px;
	background: transparent;
	color: var(--text-muted);
	cursor: pointer;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	transition: color 140ms ease, background-color 140ms ease;
}

.pw-toggle:hover { color: var(--text); background: var(--surface-hover); }
.pw-toggle:focus-visible { outline: 2px solid var(--primary); outline-offset: 1px; }

.strength {
	margin-top: 0.45rem;
	display: none;
	flex-direction: column;
	gap: 0.3rem;
}

.strength.show { display: flex; }

.strength-bars {
	display: grid;
	grid-template-columns: repeat(4, 1fr);
	gap: 4px;
}

.strength-bar {
	height: 4px;
	border-radius: 999px;
	background: var(--border);
	transition: background-color 180ms ease;
}

.strength[data-score="1"] .strength-bar:nth-child(-n+1) { background: var(--weak); }
.strength[data-score="2"] .strength-bar:nth-child(-n+2) { background: var(--warn); }
.strength[data-score="3"] .strength-bar:nth-child(-n+3) { background: #3b82f6; }
.strength[data-score="4"] .strength-bar:nth-child(-n+4) { background: var(--ok); }

.strength-label {
	font-size: 0.76rem;
	color: var(--text-muted);
}

.hint {
	margin-top: 0.35rem;
	font-size: 0.78rem;
	color: var(--text-muted);
	line-height: 1.4;
}

.btn {
	width: 100%;
	min-height: 42px;
	padding: 0.65rem 1rem;
	font-size: 0.925rem;
	font-weight: 600;
	font-family: inherit;
	border: none;
	border-radius: 10px;
	cursor: pointer;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	gap: 0.5rem;
	transition: background-color 140ms ease, transform 80ms ease, box-shadow 140ms ease, opacity 140ms ease;
}

.btn:active:not(:disabled) { transform: scale(0.99); }
.btn:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
.btn:disabled { opacity: 0.68; cursor: not-allowed; }

.btn-primary {
	background: var(--primary);
	color: #ffffff;
	box-shadow: 0 1px 2px rgba(37, 99, 235, 0.25), 0 4px 12px -4px rgba(37, 99, 235, 0.4);
}

.btn-primary:hover:not(:disabled) { background: var(--primary-hover); }

.btn-secondary {
	background: var(--surface);
	color: var(--text-secondary);
	border: 1px solid var(--border-strong);
}

.btn-secondary:hover:not(:disabled) {
	background: var(--surface-hover);
	color: var(--text);
}

.btn-link {
	background: none;
	border: none;
	color: var(--primary-soft-text);
	font: inherit;
	font-size: 0.82rem;
	font-weight: 600;
	cursor: pointer;
	padding: 0;
	text-decoration: none;
}

.btn-link:hover { text-decoration: underline; }

.spinner {
	width: 16px;
	height: 16px;
	border: 2px solid rgba(255, 255, 255, 0.35);
	border-top-color: #ffffff;
	border-radius: 50%;
	animation: spin 650ms linear infinite;
	display: none;
}

.btn.loading .spinner { display: inline-block; }

.actions {
	display: flex;
	flex-direction: column;
	gap: 0.625rem;
	margin-top: 1.25rem;
}

.hidden { display: none !important; }

.account-card {
	display: flex;
	align-items: center;
	gap: 0.75rem;
	padding: 0.75rem;
	border-radius: 12px;
	background: var(--surface-subtle);
	border: 1px solid var(--border);
	margin-bottom: 1rem;
}

.avatar {
	width: 36px;
	height: 36px;
	border-radius: 999px;
	background: linear-gradient(135deg, #2563eb 0%, #6366f1 100%);
	color: #ffffff;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	font-size: 0.82rem;
	font-weight: 700;
	flex-shrink: 0;
	text-transform: uppercase;
}

.account-info { flex: 1; min-width: 0; }
.account-name { font-size: 0.875rem; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.account-email { font-size: 0.78rem; color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.url-box {
	display: flex;
	align-items: center;
	gap: 0.5rem;
	padding: 0.5rem 0.5rem 0.5rem 0.75rem;
	border-radius: 10px;
	background: var(--surface-subtle);
	border: 1px solid var(--border);
	margin: 0.5rem 0 1rem;
}

.url-box code {
	flex: 1;
	min-width: 0;
	font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
	font-size: 0.78rem;
	color: var(--text-secondary);
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.copy-btn {
	flex-shrink: 0;
	padding: 0.35rem 0.65rem;
	font-size: 0.76rem;
	font-weight: 600;
	font-family: inherit;
	border-radius: 7px;
	border: 1px solid var(--border-strong);
	background: var(--surface);
	color: var(--text);
	cursor: pointer;
}

.copy-btn:hover { background: var(--surface-hover); }

/* Consent connection visual */
.connect-header {
	display: flex;
	align-items: center;
	justify-content: center;
	gap: 0.75rem;
	margin-bottom: 1.25rem;
}

.connect-node {
	width: 46px;
	height: 46px;
	border-radius: 12px;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	border: 1px solid var(--border);
	background: var(--surface-subtle);
	color: var(--text);
	font-weight: 700;
	font-size: 1rem;
}

.connect-node.server {
	background: linear-gradient(135deg, #2563eb 0%, #4f46e5 100%);
	color: #ffffff;
	border-color: transparent;
	box-shadow: 0 4px 12px rgba(37, 99, 235, 0.28);
}

.connect-dots {
	display: flex;
	align-items: center;
	gap: 4px;
	color: var(--text-muted);
}

.connect-dots span {
	width: 4px;
	height: 4px;
	border-radius: 999px;
	background: currentColor;
	opacity: 0.55;
}

.center-text { text-align: center; }

.client-meta-line {
	font-size: 0.78rem;
	color: var(--text-muted);
	word-break: break-all;
	margin: -0.75rem 0 1.125rem;
	text-align: center;
}

.scope-list {
	list-style: none;
	padding: 0;
	margin: 0;
	display: grid;
	gap: 0.5rem;
}

.scope-item {
	display: flex;
	align-items: flex-start;
	gap: 0.65rem;
	padding: 0.65rem 0.75rem;
	border-radius: 10px;
	background: var(--surface-subtle);
	border: 1px solid var(--border);
}

.scope-check {
	width: 20px;
	height: 20px;
	border-radius: 999px;
	background: var(--primary-soft);
	color: var(--primary-soft-text);
	display: inline-flex;
	align-items: center;
	justify-content: center;
	flex-shrink: 0;
	margin-top: 1px;
}

.scope-title { font-size: 0.85rem; font-weight: 600; color: var(--text); line-height: 1.3; }
.scope-desc { font-size: 0.78rem; color: var(--text-muted); line-height: 1.35; margin-top: 2px; }

.skeleton {
	height: 14px;
	border-radius: 6px;
	background: linear-gradient(90deg, var(--surface-subtle) 25%, var(--surface-hover) 50%, var(--surface-subtle) 75%);
	background-size: 200% 100%;
	animation: shimmer 1.2s ease-in-out infinite;
	margin-bottom: 0.625rem;
}

@keyframes shimmer {
	from { background-position: 200% 0; }
	to { background-position: -200% 0; }
}

.footer {
	display: flex;
	align-items: center;
	justify-content: center;
	gap: 0.4rem;
	font-size: 0.78rem;
	color: var(--text-muted);
	text-align: center;
	padding: 0 0.5rem;
}

.footer svg { flex-shrink: 0; opacity: 0.8; }

.divider {
	height: 1px;
	background: var(--border);
	margin: 1rem 0;
}

@media (max-width: 480px) {
	.card { padding: 1.5rem 1.25rem; border-radius: 14px; }
}
`;

const SHARED_CLIENT_HELPERS = `
function friendlyClientName(clientId) {
	if (!clientId) return { name: "MCP Client", host: "" };
	try {
		const url = new URL(clientId);
		const host = url.hostname.toLowerCase();
		if (host === "claude.ai" || host.endsWith(".claude.ai") || host.endsWith(".anthropic.com")) {
			return { name: "Claude", host };
		}
		if (host === "chatgpt.com" || host.endsWith(".chatgpt.com") || host.endsWith(".openai.com")) {
			return { name: "ChatGPT", host };
		}
		return { name: host, host };
	} catch {
		return { name: clientId.length > 36 ? clientId.slice(0, 33) + "…" : clientId, host: "" };
	}
}

function initialsOf(name, email) {
	const source = (name || email || "U").trim();
	const parts = source.split(/[\\s@._-]+/).filter(Boolean);
	if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
	return source.slice(0, 2).toUpperCase();
}
`;

const SECURITY_FOOTER = `
<footer class="footer">
	<svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
		<rect x="4" y="11" width="16" height="10" rx="2" stroke="currentColor" stroke-width="2"/>
		<path d="M8 11V8a4 4 0 0 1 8 0v3" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
	</svg>
	<span>Secured with OAuth 2.1 + PKCE · Tenant-isolated access</span>
</footer>`;

export function renderSignInPage(_request: Request): Response {
	const nonce = createNonce();
	const html = `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>Sign in — Stockroom Sales MCP</title>
	<style>${SHARED_STYLES}</style>
</head>
<body>
	<div class="shell">
		<main class="card">
			<div class="brand">
				<div class="brand-icon">${BRAND_MARK_SVG}</div>
				<div class="brand-meta">
					<span class="brand-name">Stockroom Sales</span>
					<span class="brand-sub">Remote MCP Server</span>
				</div>
			</div>

			<div class="client-pill" id="client-pill" role="status">
				<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
					<path d="M10 13a5 5 0 0 0 7.07 0l2.83-2.83a5 5 0 0 0-7.07-7.07L11.2 4.7" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
					<path d="M14 11a5 5 0 0 0-7.07 0L4.1 13.83a5 5 0 0 0 7.07 7.07l1.63-1.6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
				</svg>
				<span class="client-pill-text" id="client-pill-text"></span>
			</div>

			<div id="signed-in-view" class="hidden">
				<h1>You're signed in</h1>
				<p class="subtitle">Connect this server in Claude or ChatGPT using your MCP endpoint below.</p>
				<div class="account-card">
					<div class="avatar" id="si-avatar">U</div>
					<div class="account-info">
						<div class="account-name" id="si-name"></div>
						<div class="account-email" id="si-email"></div>
					</div>
				</div>
				<label for="mcp-url-code">MCP Server URL</label>
				<div class="url-box">
					<code id="mcp-url-code"></code>
					<button type="button" class="copy-btn" id="copy-url-btn">Copy</button>
				</div>
				<button type="button" class="btn btn-secondary" id="signout-btn">Sign out</button>
			</div>

			<div id="auth-view">
				<h1 id="heading">Welcome back</h1>
				<p class="subtitle" id="subtitle">Sign in to connect your account and company workspace.</p>

				<div class="segmented" id="mode-tabs" data-mode="signin" role="tablist" aria-label="Authentication mode">
					<div class="tab-indicator" aria-hidden="true"></div>
					<button type="button" class="tab" id="tab-signin" role="tab" aria-selected="true" aria-controls="auth-form">Sign in</button>
					<button type="button" class="tab" id="tab-signup" role="tab" aria-selected="false" aria-controls="auth-form">Create account</button>
				</div>

				<div class="alert alert-error" id="error" role="alert" aria-live="polite">
					<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
						<circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2"/>
						<path d="M12 8v5M12 16h.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
					</svg>
					<span id="error-text"></span>
				</div>

				<div class="alert alert-success" id="notice" role="status" aria-live="polite">
					<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
						<circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2"/>
						<path d="m8.5 12.5 2.5 2.5 4.5-5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
					</svg>
					<span id="notice-text"></span>
				</div>

				<form id="auth-form" novalidate>
					<div class="field hidden" id="name-field">
						<label for="name">Full name</label>
						<input id="name" name="name" type="text" autocomplete="name" placeholder="Ada Lovelace">
					</div>

					<div class="field">
						<label for="email">Work email</label>
						<input id="email" name="email" type="email" autocomplete="email" inputmode="email" required placeholder="you@company.com">
					</div>

					<div class="field">
						<label for="password">Password</label>
						<div class="input-wrap">
							<input id="password" name="password" class="has-toggle" type="password" autocomplete="current-password" required minlength="8" placeholder="At least 8 characters">
							<button type="button" class="pw-toggle" id="pw-toggle" aria-label="Show password" aria-pressed="false">
								<svg id="eye-open" width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
									<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" stroke="currentColor" stroke-width="1.8"/>
									<circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.8"/>
								</svg>
								<svg id="eye-closed" class="hidden" width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
									<path d="M3 3l18 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
									<path d="M10.6 10.6a2 2 0 0 0 2.8 2.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
									<path d="M9.9 5.2A10.7 10.7 0 0 1 12 5c6.5 0 10 7 10 7a18.2 18.2 0 0 1-4.1 4.9M6.2 6.2A18 18 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 3.7-.7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
								</svg>
							</button>
						</div>
						<div class="strength" id="strength" data-score="0" aria-live="polite">
							<div class="strength-bars">
								<div class="strength-bar"></div>
								<div class="strength-bar"></div>
								<div class="strength-bar"></div>
								<div class="strength-bar"></div>
							</div>
							<span class="strength-label" id="strength-label">Use at least 8 characters.</span>
						</div>
						<p class="hint hidden" id="signup-hint">A personal company workspace with admin access is created automatically for your account.</p>
					</div>

					<button type="submit" class="btn btn-primary" id="submit-btn">
						<span class="spinner" aria-hidden="true"></span>
						<span id="submit-label">Sign in</span>
					</button>
				</form>
			</div>
		</main>
		${SECURITY_FOOTER}
	</div>

	<script nonce="${nonce}">
		(() => {
			${SHARED_CLIENT_HELPERS}
			const params = new URLSearchParams(window.location.search);
			const rawQuery = window.location.search.startsWith("?") ? window.location.search.slice(1) : "";
			let mode = "signin";

			const clientPill = document.getElementById("client-pill");
			const clientPillText = document.getElementById("client-pill-text");
			const authView = document.getElementById("auth-view");
			const signedInView = document.getElementById("signed-in-view");
			const modeTabs = document.getElementById("mode-tabs");
			const tabSignIn = document.getElementById("tab-signin");
			const tabSignUp = document.getElementById("tab-signup");
			const heading = document.getElementById("heading");
			const subtitle = document.getElementById("subtitle");
			const form = document.getElementById("auth-form");
			const nameField = document.getElementById("name-field");
			const nameInput = document.getElementById("name");
			const emailInput = document.getElementById("email");
			const passwordInput = document.getElementById("password");
			const pwToggle = document.getElementById("pw-toggle");
			const eyeOpen = document.getElementById("eye-open");
			const eyeClosed = document.getElementById("eye-closed");
			const strengthEl = document.getElementById("strength");
			const strengthLabel = document.getElementById("strength-label");
			const signupHint = document.getElementById("signup-hint");
			const submitBtn = document.getElementById("submit-btn");
			const submitLabel = document.getElementById("submit-label");
			const errorEl = document.getElementById("error");
			const errorText = document.getElementById("error-text");
			const noticeEl = document.getElementById("notice");
			const noticeText = document.getElementById("notice-text");

			const clientId = params.get("client_id");
			if (clientId) {
				const client = friendlyClientName(clientId);
				clientPillText.textContent = "";
				const prefix = document.createTextNode("Connecting ");
				const strong = document.createElement("strong");
				strong.textContent = client.name;
				const suffix = document.createTextNode(" to your workspace");
				clientPillText.append(prefix, strong, suffix);
				clientPill.classList.add("show");
			}

			const queryError = params.get("error_description") || params.get("error");
			if (queryError) setError(queryError);

			function setError(msg) {
				errorText.textContent = msg || "";
				errorEl.classList.remove("show");
				if (msg) {
					void errorEl.offsetWidth;
					errorEl.classList.add("show");
				}
			}

			function setNotice(msg) {
				noticeText.textContent = msg || "";
				noticeEl.classList.toggle("show", Boolean(msg));
			}

			function setLoading(loading) {
				submitBtn.disabled = loading;
				submitBtn.classList.toggle("loading", loading);
				submitLabel.textContent = loading
					? (mode === "signup" ? "Creating account…" : "Signing in…")
					: (mode === "signup" ? "Create account" : "Sign in");
			}

			function clearInvalid() {
				for (const el of [nameInput, emailInput, passwordInput]) {
					el.removeAttribute("aria-invalid");
				}
			}

			function scorePassword(value) {
				if (!value) return { score: 0, label: "Use at least 8 characters." };
				let score = 0;
				if (value.length >= 8) score++;
				if (value.length >= 12) score++;
				if (/[A-Z]/.test(value) && /[a-z]/.test(value)) score++;
				if (/[0-9]/.test(value) || /[^A-Za-z0-9]/.test(value)) score++;
				const labels = [
					"Too short — use at least 8 characters.",
					"Weak — add uppercase letters or numbers.",
					"Fair — consider making it longer.",
					"Good password.",
					"Strong password.",
				];
				return { score: Math.min(4, Math.max(value.length < 8 ? 1 : score, 1)), label: labels[Math.min(4, value.length < 8 ? 0 : score)] };
			}

			function updateStrength() {
				if (mode !== "signup") {
					strengthEl.classList.remove("show");
					return;
				}
				const result = scorePassword(passwordInput.value);
				strengthEl.dataset.score = String(result.score);
				strengthLabel.textContent = result.label;
				strengthEl.classList.toggle("show", passwordInput.value.length > 0);
			}

			function setMode(next) {
				mode = next;
				clearInvalid();
				setError("");
				setNotice("");
				const isSignUp = mode === "signup";
				modeTabs.dataset.mode = mode;
				tabSignIn.setAttribute("aria-selected", String(!isSignUp));
				tabSignUp.setAttribute("aria-selected", String(isSignUp));
				nameField.classList.toggle("hidden", !isSignUp);
				signupHint.classList.toggle("hidden", !isSignUp);
				nameInput.required = isSignUp;
				passwordInput.autocomplete = isSignUp ? "new-password" : "current-password";
				heading.textContent = isSignUp ? "Create your account" : "Welcome back";
				subtitle.textContent = isSignUp
					? "Sign up to start using Stockroom Sales across Claude and ChatGPT."
					: "Sign in to connect your account and company workspace.";
				submitLabel.textContent = isSignUp ? "Create account" : "Sign in";
				updateStrength();
				if (isSignUp) nameInput.focus();
				else emailInput.focus();
			}

			function showSignedIn(user) {
				authView.classList.add("hidden");
				signedInView.classList.remove("hidden");
				document.getElementById("si-avatar").textContent = initialsOf(user.name, user.email);
				document.getElementById("si-name").textContent = user.name || "Signed-in user";
				document.getElementById("si-email").textContent = user.email || "";
				const mcpUrl = window.location.origin + "/mcp";
				document.getElementById("mcp-url-code").textContent = mcpUrl;
			}

			tabSignIn.addEventListener("click", () => setMode("signin"));
			tabSignUp.addEventListener("click", () => setMode("signup"));
			passwordInput.addEventListener("input", updateStrength);

			pwToggle.addEventListener("click", () => {
				const showing = passwordInput.type === "text";
				passwordInput.type = showing ? "password" : "text";
				pwToggle.setAttribute("aria-pressed", String(!showing));
				pwToggle.setAttribute("aria-label", showing ? "Show password" : "Hide password");
				eyeOpen.classList.toggle("hidden", !showing);
				eyeClosed.classList.toggle("hidden", showing);
				passwordInput.focus();
			});

			document.getElementById("copy-url-btn").addEventListener("click", async (event) => {
				const btn = event.currentTarget;
				try {
					await navigator.clipboard.writeText(window.location.origin + "/mcp");
					btn.textContent = "Copied";
					setTimeout(() => { btn.textContent = "Copy"; }, 1800);
				} catch {
					btn.textContent = "Select URL";
				}
			});

			document.getElementById("signout-btn").addEventListener("click", async (event) => {
				const btn = event.currentTarget;
				btn.disabled = true;
				await fetch("/api/auth/sign-out", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					credentials: "same-origin",
					body: "{}",
				}).catch(() => null);
				signedInView.classList.add("hidden");
				authView.classList.remove("hidden");
				btn.disabled = false;
				setNotice("Signed out.");
				emailInput.focus();
			});

			// If opened directly without an OAuth request and already signed in, show account card.
			if (!rawQuery) {
				fetch("/api/auth/get-session", { credentials: "same-origin" })
					.then((res) => (res.ok ? res.json() : null))
					.then((data) => {
						if (data && data.user) showSignedIn(data.user);
					})
					.catch(() => {});
			}

			form.addEventListener("submit", async (event) => {
				event.preventDefault();
				clearInvalid();
				setError("");
				setNotice("");

				const name = nameInput.value.trim();
				const email = emailInput.value.trim();
				const password = passwordInput.value;

				if (mode === "signup" && !name) {
					nameInput.setAttribute("aria-invalid", "true");
					setError("Please enter your full name.");
					nameInput.focus();
					return;
				}
				if (!email || !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)) {
					emailInput.setAttribute("aria-invalid", "true");
					setError("Please enter a valid email address.");
					emailInput.focus();
					return;
				}
				if (password.length < 8) {
					passwordInput.setAttribute("aria-invalid", "true");
					setError("Password must be at least 8 characters long.");
					passwordInput.focus();
					return;
				}

				setLoading(true);

				const endpoint = mode === "signup" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
				const payload = mode === "signup" ? { name, email, password } : { email, password };
				if (rawQuery) payload.oauth_query = rawQuery;

				try {
					const response = await fetch(endpoint, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						credentials: "same-origin",
						body: JSON.stringify(payload),
					});

					const data = await response.json().catch(() => ({}));
					if (!response.ok) {
						setError(data.message || data.error_description || data.error || "Invalid email or password.");
						setLoading(false);
						return;
					}

					if (data.redirect && typeof data.url === "string" && data.url) {
						window.location.assign(data.url);
						return;
					}

					if (rawQuery) {
						window.location.assign("/consent?" + rawQuery);
						return;
					}

					if (data.user) {
						showSignedIn(data.user);
						setLoading(false);
						return;
					}

					setNotice("Signed in successfully.");
					setLoading(false);
				} catch {
					setError("Unable to reach the server. Check your connection and try again.");
					setLoading(false);
				}
			});
		})();
	</script>
</body>
</html>`;

	return htmlResponse(html, nonce);
}

export function renderConsentPage(_request: Request): Response {
	const nonce = createNonce();
	const html = `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>Authorize Access — Stockroom Sales MCP</title>
	<style>${SHARED_STYLES}</style>
</head>
<body>
	<div class="shell">
		<main class="card">
			<div class="connect-header" aria-hidden="true">
				<div class="connect-node" id="client-badge">C</div>
				<div class="connect-dots"><span></span><span></span><span></span></div>
				<div class="connect-node server">${BRAND_MARK_SVG}</div>
			</div>

			<h1 class="center-text" id="heading">Authorize access</h1>
			<p class="subtitle center-text" id="subtitle">Loading connection details…</p>
			<p class="client-meta-line hidden" id="client-meta"></p>

			<div class="alert alert-error" id="error" role="alert" aria-live="polite">
				<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
					<circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2"/>
					<path d="M12 8v5M12 16h.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
				</svg>
				<span id="error-text"></span>
			</div>

			<div id="loading-state">
				<div class="skeleton" style="width: 100%; height: 54px;"></div>
				<div class="skeleton" style="width: 60%;"></div>
				<div class="skeleton" style="width: 100%; height: 46px;"></div>
				<div class="skeleton" style="width: 100%; height: 46px;"></div>
			</div>

			<div id="missing-state" class="hidden">
				<label for="consent-mcp-url">MCP Server URL</label>
				<div class="url-box">
					<code id="consent-mcp-url"></code>
					<button type="button" class="copy-btn" id="consent-copy-btn">Copy</button>
				</div>
				<a class="btn btn-secondary" href="/sign-in">Go to sign-in</a>
			</div>

			<div id="content" class="hidden">
				<div class="account-card">
					<div class="avatar" id="user-avatar">U</div>
					<div class="account-info">
						<div class="account-name" id="user-name"></div>
						<div class="account-email" id="user-email"></div>
					</div>
					<button type="button" class="btn-link" id="switch-account-btn">Switch</button>
				</div>

				<div class="field">
					<label for="company-select">Company workspace</label>
					<select id="company-select"></select>
					<p class="hint">Your sales data and tools will be strictly scoped to this workspace.</p>
				</div>

				<div class="divider"></div>

				<div>
					<label>Permissions requested</label>
					<ul class="scope-list" id="scope-list"></ul>
				</div>

				<div class="actions">
					<button type="button" class="btn btn-primary" id="allow-btn">
						<span class="spinner" aria-hidden="true"></span>
						<span id="allow-label">Allow access</span>
					</button>
					<button type="button" class="btn btn-secondary" id="deny-btn">Cancel &amp; deny</button>
				</div>
			</div>
		</main>
		${SECURITY_FOOTER}
	</div>

	<script nonce="${nonce}">
		(() => {
			${SHARED_CLIENT_HELPERS}
			const params = new URLSearchParams(window.location.search);
			const rawQuery = window.location.search.startsWith("?") ? window.location.search.slice(1) : "";

			const clientBadge = document.getElementById("client-badge");
			const heading = document.getElementById("heading");
			const subtitle = document.getElementById("subtitle");
			const clientMeta = document.getElementById("client-meta");
			const errorEl = document.getElementById("error");
			const errorText = document.getElementById("error-text");
			const loadingState = document.getElementById("loading-state");
			const missingState = document.getElementById("missing-state");
			const content = document.getElementById("content");
			const companySelect = document.getElementById("company-select");
			const scopeList = document.getElementById("scope-list");
			const allowBtn = document.getElementById("allow-btn");
			const allowLabel = document.getElementById("allow-label");
			const denyBtn = document.getElementById("deny-btn");

			const SCOPE_INFO = {
				openid: { title: "Verify your identity", desc: "Confirm which account is connecting." },
				profile: { title: "Read your profile", desc: "Access your display name and profile image." },
				email: { title: "Read your email address", desc: "Identify your account by email." },
				offline_access: { title: "Maintain access", desc: "Refresh tokens automatically so you stay connected." },
			};

			function setError(msg) {
				errorText.textContent = msg || "";
				errorEl.classList.remove("show");
				if (msg) {
					void errorEl.offsetWidth;
					errorEl.classList.add("show");
				}
			}

			function createCheckIcon() {
				const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
				svg.setAttribute("width", "12");
				svg.setAttribute("height", "12");
				svg.setAttribute("viewBox", "0 0 24 24");
				svg.setAttribute("fill", "none");
				svg.setAttribute("aria-hidden", "true");
				const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
				path.setAttribute("d", "m5 12.5 4.5 4.5L19 7.5");
				path.setAttribute("stroke", "currentColor");
				path.setAttribute("stroke-width", "2.6");
				path.setAttribute("stroke-linecap", "round");
				path.setAttribute("stroke-linejoin", "round");
				svg.appendChild(path);
				return svg;
			}

			function setSubmitting(submitting, accepting) {
				allowBtn.disabled = submitting;
				denyBtn.disabled = submitting;
				allowBtn.classList.toggle("loading", submitting && accepting);
				allowLabel.textContent = submitting && accepting ? "Authorizing…" : "Allow access";
			}

			async function init() {
				if (!rawQuery) {
					loadingState.classList.add("hidden");
					heading.textContent = "No active request";
					subtitle.textContent = "Start the connection from Claude or ChatGPT using the MCP server URL below.";
					document.getElementById("consent-mcp-url").textContent = window.location.origin + "/mcp";
					missingState.classList.remove("hidden");
					return;
				}

				const sessionRes = await fetch("/api/auth/get-session", { credentials: "same-origin" });
				const sessionData = await sessionRes.json().catch(() => null);
				if (!sessionRes.ok || !sessionData || !sessionData.user) {
					window.location.assign("/sign-in?" + rawQuery);
					return;
				}

				const clientId = params.get("client_id") || "";
				const client = friendlyClientName(clientId);
				clientBadge.textContent = client.name.slice(0, 1).toUpperCase();
				heading.textContent = "Connect " + client.name;
				subtitle.textContent = client.name + " wants to access your Stockroom Sales workspace.";
				if (clientId) {
					clientMeta.textContent = clientId;
					clientMeta.classList.remove("hidden");
				}

				document.getElementById("user-avatar").textContent = initialsOf(sessionData.user.name, sessionData.user.email);
				document.getElementById("user-name").textContent = sessionData.user.name || "Signed-in user";
				document.getElementById("user-email").textContent = sessionData.user.email || "";

				const scopes = (params.get("scope") || "openid").split(/\\s+/).filter(Boolean);
				scopeList.textContent = "";
				for (const scope of scopes) {
					const info = SCOPE_INFO[scope] || { title: scope, desc: "Requested OAuth scope." };
					const li = document.createElement("li");
					li.className = "scope-item";
					const iconWrap = document.createElement("span");
					iconWrap.className = "scope-check";
					iconWrap.appendChild(createCheckIcon());
					const textWrap = document.createElement("div");
					const title = document.createElement("div");
					title.className = "scope-title";
					title.textContent = info.title;
					const desc = document.createElement("div");
					desc.className = "scope-desc";
					desc.textContent = info.desc;
					textWrap.append(title, desc);
					li.append(iconWrap, textWrap);
					scopeList.appendChild(li);
				}

				const orgRes = await fetch("/api/auth/organization/list", { credentials: "same-origin" });
				const orgs = orgRes.ok ? await orgRes.json().catch(() => []) : [];
				const orgList = Array.isArray(orgs) ? orgs : (Array.isArray(orgs.organizations) ? orgs.organizations : []);
				companySelect.textContent = "";
				if (orgList.length === 0) {
					const opt = document.createElement("option");
					opt.value = "";
					opt.textContent = "Personal workspace";
					companySelect.appendChild(opt);
				} else {
					const activeId = sessionData.session && sessionData.session.activeOrganizationId;
					for (const org of orgList) {
						const opt = document.createElement("option");
						opt.value = org.id;
						opt.textContent = org.name;
						if (org.id === activeId) opt.selected = true;
						companySelect.appendChild(opt);
					}
				}

				loadingState.classList.add("hidden");
				content.classList.remove("hidden");
				allowBtn.focus();
			}

			document.getElementById("consent-copy-btn").addEventListener("click", async (event) => {
				const btn = event.currentTarget;
				try {
					await navigator.clipboard.writeText(window.location.origin + "/mcp");
					btn.textContent = "Copied";
					setTimeout(() => { btn.textContent = "Copy"; }, 1800);
				} catch {
					btn.textContent = "Select URL";
				}
			});

			document.getElementById("switch-account-btn").addEventListener("click", async () => {
				await fetch("/api/auth/sign-out", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					credentials: "same-origin",
					body: "{}",
				}).catch(() => null);
				window.location.assign("/sign-in?" + rawQuery);
			});

			async function submitConsent(accept) {
				setError("");
				setSubmitting(true, accept);

				try {
					if (accept && companySelect.value) {
						const activeRes = await fetch("/api/auth/organization/set-active", {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							credentials: "same-origin",
							body: JSON.stringify({ organizationId: companySelect.value }),
						});
						if (!activeRes.ok) {
							const activeErr = await activeRes.json().catch(() => ({}));
							setError(activeErr.message || "Could not select that company workspace.");
							setSubmitting(false, false);
							return;
						}
					}

					const response = await fetch("/api/auth/oauth2/consent", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						credentials: "same-origin",
						body: JSON.stringify({
							accept,
							oauth_query: rawQuery,
						}),
					});

					const data = await response.json().catch(() => ({}));
					if (!response.ok) {
						setError(data.error_description || data.message || data.error || "Could not complete authorization.");
						setSubmitting(false, false);
						return;
					}

					if (typeof data.url === "string" && data.url) {
						window.location.assign(data.url);
						return;
					}

					setError("Authorization finished without a redirect URL.");
					setSubmitting(false, false);
				} catch {
					setError("Unable to reach the server. Check your connection and try again.");
					setSubmitting(false, false);
				}
			}

			allowBtn.addEventListener("click", () => submitConsent(true));
			denyBtn.addEventListener("click", () => submitConsent(false));

			init().catch(() => {
				loadingState.classList.add("hidden");
				heading.textContent = "Unable to load request";
				subtitle.textContent = "Something went wrong while loading your authorization details.";
				setError("Please reload this page or start the connection again.");
			});
		})();
	</script>
</body>
</html>`;

	return htmlResponse(html, nonce);
}

/**
 * Signed-in page for accepting a company invitation (no email is sent by this server).
 * Security: strict CSP nonce, zero innerHTML, X-Frame-Options: DENY, Cache-Control: no-store.
 */
export function renderAcceptInvitationPage(_request: Request): Response {
	const nonce = createNonce();
	const html = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<title>Accept invitation</title>
	<style>${SHARED_STYLES}</style>
</head>
<body>
	<main class="shell">
		<section class="card">
			<div class="brand">
				<span class="brand-mark">${BRAND_MARK_SVG}</span>
				<span class="brand-name">Stockroom MCP</span>
			</div>
			<h1 id="heading">Accept company invitation</h1>
			<p id="subtitle" class="subtitle">
				Only a signed-in user with a verified email matching this invitation can accept it.
			</p>
			<div id="statusBox" class="alert hidden" role="status"></div>
			<div class="actions">
				<button id="acceptBtn" type="button" class="btn btn-primary">Accept invitation</button>
				<a id="signInLink" class="btn btn-secondary" href="/sign-in">Sign in</a>
			</div>
		</section>
	</main>
	<script nonce="${nonce}">
		(() => {
			const params = new URLSearchParams(window.location.search);
			const id = params.get("id") || "";
			const statusBox = document.getElementById("statusBox");
			const acceptBtn = document.getElementById("acceptBtn");

			function show(kind, msg) {
				statusBox.className = "alert " + (kind === "ok" ? "alert-success" : "alert-danger");
				statusBox.textContent = msg;
			}

			if (!id) {
				acceptBtn.disabled = true;
				show("error", "Missing invitation ID in the URL.");
				return;
			}

			acceptBtn.addEventListener("click", async () => {
				acceptBtn.disabled = true;
				try {
					const res = await fetch("/api/invitations/accept", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ id }),
					});
					const data = await res.json();
					if (!res.ok) {
						show("error", data.error || "Could not accept invitation.");
						acceptBtn.disabled = false;
						return;
					}
					show("ok", "Invitation accepted! Reconnect your MCP client and select this company to start working in it.");
				} catch {
					show("error", "Network error. Please try again.");
					acceptBtn.disabled = false;
				}
			});
		})();
	</script>
</body>
</html>`;

	return htmlResponse(html, nonce);
}
