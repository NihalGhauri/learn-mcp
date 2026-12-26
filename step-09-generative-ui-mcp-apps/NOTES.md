# Step 09 notes: Generative UI with MCP Apps

Live server: https://learn-mcp-step-09.nihalghouri321.workers.dev/mcp
Route: TODO (keep one: Semester edition / On my own / FDE Hackathon)
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

Added interactive React widgets served as self-contained `ui://` MCP Apps resources using standard `@modelcontextprotocol/ext-apps` APIs only (no `window.openai`, no client-specific APIs, no external CDNs):

- **`OrdersTable`** (`ui://stockroom/orders-table.html`, linked to `list_orders`): sortable semantic table, status text badges, filter chips, payload cap (`capOrdersPayload` at 100 KB max), `Next page` / `Previous` pagination calling `list_orders` via `app.callServerTool`, and `Ask` row action via `app.sendMessage`.
- **`SalesChart`** (`ui://stockroom/sales-chart.html`, linked to `get_sales_summary`): vertical columns for `month`, horizontal bars for `product`/`customer`, keyboard-selectable detail strip, and a `Chart` / `Table` toggle.
- **`OrderForm`** (`ui://stockroom/order-form.html`, linked to new read-only `show_order_form`): preloads capped company-scoped customer (50) and product (100) picklists under forced RLS, validates line items, shows an estimated preview subtotal, and calls `create_order` back through the host via `app.callServerTool` (no tokens or `org_id` in the iframe).
- **Widget build pipeline:** `scripts/build-widgets.ts` compiles each widget entry independently with `@vitejs/plugin-react` + `vite-plugin-singlefile` into `dist-widgets/*.html`, checks source and bundle safety rules, and `src/widgets.ts` imports them via Vite `?raw` imports with strict block-all CSP (`connectDomains: []`, `resourceDomains: []`, `baseUriDomains: []`).
- **Commands:** `npm run build:widgets`, `npm run typecheck`, `npm test`, `npm run build`, `npm run deploy` (`build`, `deploy`, `typecheck`, `check`, and `test` all build widgets first).

## My decisions

- Separated `show_order_form` (read-only opener) from `create_order` (atomic write) so opening the order form never writes to Postgres before the user submits.
- Tightened tool descriptions so `get_sales_summary` (SalesChart) is preferred over text-only `answer_business_question` for monthly revenue, top products, and best customers, and `create_order` is never called to guess missing IDs.
- Used `scripts/build-widgets.ts` with one Vite pass per HTML entry and a separate `tsconfig.widgets.json` so `dist-widgets/` bundles stay completely standalone and DOM globals stay out of Worker types.
- Kept the React source check for `dangerouslySetInnerHTML` on `widgets/` source files instead of the minified bundle (React DOM's own runtime includes that prop name).

## Deployment & verification

- **Worker version:** `bb0c3c7b-6d62-45ab-a230-c4cf43bd7ae9` (`266 ms` startup, gzip upload `1570.63 KiB`)
- **Widget bundles:** `orders-table.html` (470.0 KiB), `sales-chart.html` (468.8 KiB), `order-form.html` (470.8 KiB)
- **Isolated step-09 resources:**
  - D1: `learn-mcp-step-09-auth` (`0bd32091-26fc-42f2-ba39-ad5f3b46e651`, migrations verified)
  - KV: `learn-mcp-step-09-settings` (`d0377df5e3164240933a0af5f0c25727`)
  - Neon branch: `step-09` (`br-falling-union-boyhlbuy`, from `step-08`, host `ep-square-art-bo200k8a.c-11.us-east-2.aws.neon.tech`)
  - Hyperdrive: `learn-mcp-step-09-neon` (`02bbfb8f7c354015b1d34520a7c07b61`), `learn-mcp-step-09-enterprise` (`2861b65ac7164513886cec8681cfab6a`), both caching disabled
  - Seeded workspace `81ea8b79-c045-4451-8b6c-985c1c32bda8` (ALL IN ONE's Workspace): 12 customers, 4 categories, 12 products, 60 orders, 77 order items
- **Automated checks:** `tsc` (Worker + widgets) 0 errors; `vp test --run` 12/12 files, 106/106 tests passing (105/106 on full run + 7/7 on `test/tenancy/tenant.test.ts` after updating tool count 16 → 17); `cf build` passed.
- **Unauthenticated smoke test:** `GET /` → `200`, `GET /.well-known/oauth-protected-resource/mcp` → `200`, `POST /mcp` → `401` with `WWW-Authenticate`.

## Cross-client test results

- **Claude (`claude.png`):** Verified dark mode rendering with no glaring white box. `OrdersTable` rendered `Page 1` (`Showing 5 orders`, `Page total $2,330.00`, `ORD-1060` to `ORD-1056`, `Paid`/`Shipped`/`Pending` text badges, `Ask`, `Previous`/`Next page`). `SalesChart` rendered `Monthly Revenue` (`Total $27,496.00`, `Chart`/`Table` toggle, vertical bars `2025-12` to `2026-09`).
- **ChatGPT (`chatgpt.png`):** Verified dark mode rendering in a custom MCP server chat. `OrdersTable` rendered paginated results (`ORD-1016` to `ORD-1012`, `Delivered` badges, `Ask`, `Previous`/`Next page`), and a newly created order (`ORD-9EEC9A80`, `2026-12-26`, `PAID`, `Clifton Books`) was queried and verified.
- **Client differences observed:** Both clients matched dark mode automatically using our host CSS variable fallbacks (ChatGPT uses a darker pure-black surface while Claude uses a dark charcoal card; both kept labels, badges, and buttons legible).

## Practice

<!-- Answer the 15 questions on your own first before recording your score here (do not copy the answer key). -->
Practice: 1 _, 2 _, 3 _, 4 _, 5 _, 6 _, 7 _, 8 _, 9 _, 10 _, 11 _, 12 _, 13 _, 14 _, 15 _

## Reflection

- What I learned: A tool shows an interactive screen by pointing `_meta.ui.resourceUri` at a self-contained `ui://` HTML resource (`text/html;profile=mcp-app`), and every click inside the iframe calls tools back through the host (`app.callServerTool`) so OAuth tokens and `org_id` stay off the page.
- What was hard, and how I got past it: `scripts/build-widgets.ts` flagged React DOM's own minified `dangerouslySetInnerHTML` string, `npm run seed:company` failed because the fresh step-09 `.dev.vars` had a placeholder `DATABASE_URL`, and `test/tenancy/tenant.test.ts` expected 16 tools instead of 17 after adding `show_order_form`. I moved the `dangerouslySetInnerHTML` check to `widgets/` source files, seeded workspace `81ea8b79-c045-4451-8b6c-985c1c32bda8` atomically on the `step-09` Neon branch under `FORCE ROW LEVEL SECURITY` (and hardened `scripts/seed-company.ts`), and updated the tenant tool-count and negative `org_id` tests.
- What I will learn next on your own: Skills over MCP (step 10), plus testing live edge cases across Claude and ChatGPT such as revoked-access errors inside an already-open widget and display-mode/safe-area behavior on mobile.
