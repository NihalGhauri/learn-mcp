// Workers-safe Client ID Metadata Document fetch transport.
// Satisfies the CIMD contract: HTTPS only, reject RFC 6890 special-use/private
// hostnames/addresses, refuse redirects (301/302/303/307/308), pass through
// 304 Not Modified for conditional revalidation, and honor method/headers/abort signal.

import { validateClientIdUrl } from "@better-auth/cimd";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_METHODS = new Set(["GET", "HEAD"]);

/**
 * Fetch a Client ID Metadata Document (or related metadata resource such as jwks_uri).
 *
 * Cloudflare Workers with `global_fetch_strictly_public` enforces outbound
 * private/internal IP blocking at the network boundary, and we also run
 * Better Auth's `validateClientIdUrl` before calling `fetch`.
 */
export async function fetchClientMetadataResource(
	input: RequestInfo | URL,
	init: RequestInit = {},
): Promise<Response> {
	const rawUrl = input instanceof Request ? input.url : String(input);

	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		throw new Error(`CIMD: invalid metadata URL: ${rawUrl}`);
	}

	// 1. HTTPS only
	if (url.protocol !== "https:") {
		throw new Error(`CIMD: only HTTPS URLs are permitted, got ${url.protocol}`);
	}

	// 2. Reject loopback, private, link-local, metadata, and other non-public hosts
	const validationError = validateClientIdUrl(url.toString());
	if (validationError !== null) {
		throw new Error(`CIMD: rejected metadata URL (${validationError})`);
	}

	// 3. Only GET and HEAD are allowed for metadata fetches
	const method = (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
	if (!ALLOWED_METHODS.has(method)) {
		throw new Error(`CIMD: HTTP method ${method} is not allowed; only GET and HEAD are permitted`);
	}

	// 4. Perform the fetch with manual redirects so 3xx responses are never followed
	const response = await fetch(url.toString(), {
		method,
		headers: init.headers,
		signal: init.signal,
		redirect: "manual",
	});

	// 5. Reject if the runtime followed a redirect anyway
	if (response.redirected) {
		await response.body?.cancel();
		throw new Error("CIMD: redirects are not allowed for metadata document fetches");
	}

	// 6. Explicitly refuse 301/302/303/307/308 redirect responses
	if (REDIRECT_STATUSES.has(response.status)) {
		await response.body?.cancel();
		throw new Error(
			`CIMD: redirect status ${response.status} is not allowed; refusing to follow redirects`,
		);
	}

	// 7. 304 Not Modified: pass through so Better Auth's CIMD plugin can revalidate
	//    a cached metadata document sent with If-None-Match / If-Modified-Since
	if (response.status === 304) {
		return response;
	}

	// 8. 204 No Content / 205 Reset Content: return without a body
	if (response.status === 204 || response.status === 205) {
		return new Response(null, {
			status: response.status,
			headers: response.headers,
		});
	}

	// 9. Return all other responses (including 500/502/503/504) so Better Auth's
	//    CIMD plugin can classify transient failures for stale-if-error caching.
	return response;
}
