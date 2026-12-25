# Step 05 notes: Relational Databases and Normal Forms with Neon

Live server: https://learn-mcp-step-05.nihalghouri321.workers.dev/mcp

## Normalization walkthrough (`staging.flat_sales` → 3NF)

We started with a single messy spreadsheet table (`staging.flat_sales`, migration `001_staging_flat_sales.sql`): **72 rows** across **60 orders** spanning Dec 2025 – Nov 2026 (gross sales **\$32,685.00**), repeating customer, product, and category columns on every order line.

### First Normal Form (1NF) — `db/migrations/002_normalize_1nf.sql`

- **Rule:** Every cell holds one single atomic value, with no repeating groups or comma-separated lists.
- **Columns that broke it:**
  - `product_sku` (4 rows packed multiple SKUs into one cell: `ORD-1014`, `ORD-1029`, `ORD-1041`, `ORD-1052`)
  - `product_name` (comma-separated product names in one cell)
  - `category_name` (e.g. `'Hardware, Consumables'` on `ORD-1014`)
  - `line_total` was also derived (`unit_price * quantity`), so we stopped storing it redundantly.
- **What changed:** Created `staging.sales_1nf` with composite primary key `(order_id, product_sku)`, copied the 68 single-product rows, and split the 4 bundle rows into 9 atomic order lines (**77 rows total**, exact same **\$32,685.00** gross sales).

### Second Normal Form (2NF) — `db/migrations/003_normalize_2nf.sql`

- **Rule:** In a table with a composite primary key `(order_id, product_sku)`, every non-key column must depend on the **whole** key, not just part of it.
- **Columns that broke it:**
  - Depend only on `order_id`: `order_date`, `order_status`, `customer_id`, `customer_name`, `customer_email`, `customer_city`
  - Depend only on `product_sku`: `product_name`, `category_name`, `category_description`, `catalog_price`
  - Depend on the **whole** key `(order_id, product_sku)`: `quantity`, `unit_price`, `notes`
- **What changed:** Split `staging.sales_1nf` into three tables: `staging.orders_2nf` (`order_id`), `staging.products_2nf` (`product_sku`), and `staging.order_items_2nf` (`(order_id, product_sku)`). Canonical product names and latest catalog prices were chosen once per SKU (`SKU-204` → `'Thermal Receipt Printer 80mm'`, `\$199.00`; `SKU-101` → `\$129.00`), while `order_items_2nf.unit_price` kept every historical sale price.

### Third Normal Form (3NF) + Multi-Tenancy — `db/migrations/004_normalize_3nf.sql`

- **Rule:** Every non-key column must depend on the key, the whole key, and **nothing but the key** (no transitive dependencies between non-key columns).
- **Columns that broke it:**
  - In `staging.orders_2nf`: `customer_name`, `customer_email`, and `customer_city` depend on `customer_id`, not directly on `order_id` (which caused `C-103` Ayesha Traders to show both `'Lahore'` and `'Karachi'`).
  - In `staging.products_2nf`: `category_description` depends on `category_name`, not directly on `product_sku`.
- **Deliberate copy on purpose (`order_items.unit_price`):** We keep `unit_price` on `public.order_items` even though `public.products.catalog_price` exists. Catalog prices change over time (for example, `SKU-101` went from `\$120.00` to `\$129.00` in June 2026); keeping `unit_price` on each order line ensures past invoices never change retroactively.
- **Multi-tenant keys (book lesson 19.7):** Every final table in `public` carries `org_id TEXT NOT NULL`, includes `org_id` in its primary key (e.g. `(org_id, order_id)`), and includes `org_id` in every foreign key (e.g. `(org_id, customer_id) REFERENCES public.customers (org_id, customer_id)`). Postgres itself now refuses to link Company A's order to Company B's customer or product.
- **Anomalies fixed:**
  - **Update anomaly:** Updating Ayesha Traders' city updates one row in `public.customers`.
  - **Insert anomaly:** New products can be added to `public.products` before any order exists.
  - **Delete anomaly:** Deleting `ORD-1056` leaves `C-112` (Quetta Fresh Foods) intact in `public.customers`, and `ON DELETE RESTRICT` stops deleting a customer who still has orders.
- **Sample data & seeding:** Migration `004` loads the sample data into `'demo-org'`. Run `npm.cmd run seed:company -- <YOUR_ORG_ID>` to copy it into your own signed-in company.

## ER diagram (final 3NF schema)

```mermaid
erDiagram
    CUSTOMERS {
        text org_id PK
        text customer_id PK
        text name "NOT NULL"
        text email "UNIQUE(org_id, email)"
        text city "NOT NULL"
        timestamptz created_at
    }

    CATEGORIES {
        text org_id PK
        text category_id PK
        text name "UNIQUE(org_id, name)"
        text description "NOT NULL"
        timestamptz created_at
    }

    PRODUCTS {
        text org_id PK
        text product_id PK
        text category_id FK "REFERENCES categories(org_id, category_id)"
        text sku "UNIQUE(org_id, sku)"
        text name "NOT NULL"
        numeric catalog_price "CHECK >= 0"
        timestamptz created_at
    }

    ORDERS {
        text org_id PK
        text order_id PK
        text customer_id FK "REFERENCES customers(org_id, customer_id)"
        date order_date "NOT NULL"
        text status "CHECK enum"
        timestamptz created_at
    }

    ORDER_ITEMS {
        text org_id PK, FK "REFERENCES orders & products"
        text order_id PK, FK
        text product_id PK, FK
        integer quantity "CHECK > 0"
        numeric unit_price "CHECK >= 0 (copy on purpose)"
        text notes
    }

    CUSTOMERS ||--o{ ORDERS : "places (ON DELETE RESTRICT)"
    CATEGORIES ||--o{ PRODUCTS : "groups (ON DELETE RESTRICT)"
    ORDERS ||--o{ ORDER_ITEMS : "contains (ON DELETE CASCADE)"
    PRODUCTS ||--o{ ORDER_ITEMS : "sold as (ON DELETE RESTRICT)"
```

## Practice questions

Practice: 1 C, 2 A, 3 D, 4 B, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C, 11 D, 12 C, 13 B, 14 B, 15 A

## Reflection

- **What I learned:** I learned how to take a messy sales spreadsheet through 1NF, 2NF and 3NF, so each fact is stored in one place, and why `unit_price` is still copied onto each order line.
- **What was hard and how I got past it:** The hardest part was telling 2NF apart from 3NF. I got past it by checking what each column really depends on: part of the composite key, or another non-key column.
- **What I will learn next on my own:** I want to learn how indexes and `EXPLAIN` work in Postgres, so I can see why a query is fast or slow.
