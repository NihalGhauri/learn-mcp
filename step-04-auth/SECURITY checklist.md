# Step 04-auth Security Checklist

## ✅ Token Validation
- [x] `/mcp` endpoint requires valid Bearer token
- [x] Returns 401 with `WWW-Authenticate: Bearer realm="MCP Resource", resource="http://localhost:8787/mcp"` when token missing
- [x] JSON error response `{ error: "Missing token" }` with `Content-Type: application/json`
- [x] Token verified via Better Auth `auth.handler` on each request

## ✅ CIMD Fetcher - Redirect Handling
- [x] **Refuses** redirects: 301, 302, 303, 307, 308
- [x] **Passes through** 304 Not Modified (Better Auth's CIMD plugin uses If-None-Match for revalidation)
- [x] Sets `redirect: "manual"` on fetch to prevent auto-following
- [x] HTTPS-only enforcement for all metadata document URLs
- [x] Private/loopback hostname rejection
- [x] Transient error handling (500/502/503/504)

## ✅ Secret Handling
- [x] `BETTER_AUTH_URL` and `BETTER_AUTH_SECRET` from Cloudflare Workers `env` (not `process.env`)
- [x] `.dev.vars` is git-ignored; contains placeholder values never to be committed
- [x] `AUTH_DB` D1 binding configured via `cloudflare.config.ts`

## ✅ Organization Plugin
- [x] `creatorRole: "admin"` - first sign-in creates personal company with user as admin
- [x] Roles: `admin` with `ac: ["update", "create", "cancel"]`, `member` with `ac: ["read"]`
- [x] `databaseHooks.createUser` for personal company creation
- [x] `list_company_members` admin-only tool returns 403-style error for non-admin roles

## ⚠️ CORS Headers - NEEDS FIX
- [ ] Add CORS headers to `/sign-in` page response for browser-based clients
- [ ] Add CORS headers to `/consent` page response
- [ ] Add `Access-Control-Allow-Origin` header to allow Claude Desktop/Claude.ai web calls
- [ ] Handle OPTIONS preflight requests for `/mcp` endpoint

## 🔧 Redirect URIs - Verified OK
- [x] `mcp()` plugin `resource` dynamically set from `env.BETTER_AUTH_URL + "/mcp"`
- [x] Matches OAuth client configuration for Claude Desktop and ChatGPT plugin
- [x] No hardcoded redirect URIs; uses environment variable

## ✅ JWT Plugin
- [x] `disableSettingJwtHeader: true` - recommended when using MCP 2.0
- [x] JWT not setting `Authorization` header; reliance on Better Auth's token handling

---

## CIMD Fetcher Redirect Behavior Details

The `src/cimd-fetch.ts` implements the following redirect policy:

| Status | Behavior | Reason |
|--------|----------|--------|
| 301 Moved Permanently | **REJECTED** | Permanent redirect - CIMD refuses |
| 302 Found | **REJECTED** | Temporary redirect - CIMD refuses |
| 303 See Other | **REJECTED** | Redirect via GET - CIMD refuses |
| 307 Temporary Redirect | **REJECTED** | Preserves method - CIMD refuses |
| 308 Permanent Redirect | **REJECTED** | Preserves method - CIMD refuses |
| 304 Not Modified | **PASS THROUGH** | Better Auth revalidates with If-None-Match |
| 204 No Content | **RETURN EMPTY** | Successful no-content response |
| 205 Reset Content | **RETURN EMPTY** | Successful reset-content response |

**Implementation**: `fetchInit: { redirect: "manual" }` ensures Workers fetch does not auto-follow redirects. The caller must inspect `response.status` and handle accordingly.

---

## Security Recommendations

1. **Deploy Worker before setting secrets**: Run `cf deploy` first to create the Worker `learn-mcp-step-04`

2. **Use `cf workers secrets update` in terminal**: 
   ```
   cf workers secrets update BETTER_AUTH_URL
   # Paste: http://localhost:8787
   
   cf workers secrets update BETTER_AUTH_SECRET
   # Paste: test-secret-must-be-32-chars-minimum
   ```

3. **Sign-in flow from clients**:
   - `claude.ai`: Start new project, add local folder, run `npm run dev`
   - `Claude Desktop`: Code tab, start Worker, connect to `/mcp`
   - `ChatGPT` (MCP plugin): Add MCP server at `http://localhost:8787/mcp`

4. **First sign-in creates personal company**: Auto-created with user as admin

5. **Multi-tenant isolation**: Notes prefixed with `org:${orgId}:user:${userId}:note:${noteId}` ensures each user only sees their own notes

6. **Admin-only tools**: `list_company_members` checks `role !== "admin"` and returns `403: Only company admins can list company members.`