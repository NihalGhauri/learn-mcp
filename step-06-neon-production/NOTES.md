Live MCP URL: <paste your deployed URL ending in /mcp>

# Step 06: Production data tools on Neon

## Live tool checks (26 December 2026, from Claude)

| Check | Result |
|---|---|
| Database connection | Connects as `stockroom_app` |
| `describe_schema` | 5 tables; `org_id` in every primary and foreign key shown |
| Data | 60 orders, 77 order items, 12 customers, 12 products, 4 categories |
| `list_orders` | Cursor page 2 continued without repeats; customer filter and date plus status filter worked |
| `get_sales_summary` | Month, product and customer each total $32,685 |
| `create_order` | Fake product and fake customer rejected; successful order not yet tested |

Not checked by these tests: forced row-level security, NOBYPASSRLS, isolation between companies, transaction rollback, Hyperdrive, query caching.

## Which check catches which bug

Confirm each result by running your tests, then fill in the last column.

| Planted bug | Check expected to catch it | Caught? |
|---|---|---|
| Policy with `WITH CHECK (true)` | Data matrix | |
| Query run outside `forTenant` | Data matrix | |
| Tool query with no `org_id` filter | Query check (the data matrix cannot, because row-level security still hides the other company's rows) | |

## Practice answers

Practice:

## Reflection

1. What I learned:
2. What was hard and how I got past it:
3. What I will learn next on my own:
