-- Migration 003: Second Normal Form (2NF)
--
-- Rule (2NF):
--   In a table with a composite primary key (order_id, product_sku), every
--   non-key column must depend on the WHOLE key — not just one half of it.
--
-- Columns in staging.sales_1nf that broke 2NF:
--   Depend ONLY on order_id (not product_sku):
--     - order_date, order_status
--     - customer_id, customer_name, customer_email, customer_city
--   Depend ONLY on product_sku (not order_id):
--     - product_name, category_name, category_description, catalog_price
--   Depend on the WHOLE key (order_id, product_sku):
--     - quantity, unit_price (actual sale price at time of order — kept on purpose!), notes
--
-- Fix:
--   Split staging.sales_1nf into three tables in staging:
--     1. staging.orders_2nf       (key: order_id)
--     2. staging.products_2nf     (key: product_sku)
--     3. staging.order_items_2nf  (key: (order_id, product_sku))
--
-- Note: customer_* still lives on orders_2nf and category_description still lives
-- on products_2nf. Those are transitive dependencies, fixed next in 004_normalize_3nf.sql.

CREATE TABLE IF NOT EXISTS staging.orders_2nf (
	order_id TEXT PRIMARY KEY,
	order_date DATE NOT NULL,
	order_status TEXT NOT NULL,
	customer_id TEXT NOT NULL,
	customer_name TEXT NOT NULL,
	customer_email TEXT NOT NULL,
	customer_city TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS staging.products_2nf (
	product_sku TEXT PRIMARY KEY,
	product_name TEXT NOT NULL,
	category_name TEXT NOT NULL,
	category_description TEXT NOT NULL,
	catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price >= 0)
);

CREATE TABLE IF NOT EXISTS staging.order_items_2nf (
	order_id TEXT NOT NULL REFERENCES staging.orders_2nf (order_id) ON DELETE CASCADE,
	product_sku TEXT NOT NULL REFERENCES staging.products_2nf (product_sku) ON DELETE RESTRICT,
	quantity INTEGER NOT NULL CHECK (quantity > 0),
	-- Deliberate historical snapshot: changing products.catalog_price must not alter past invoices.
	unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
	notes TEXT,
	PRIMARY KEY (order_id, product_sku)
);

-- Move order-level facts (one row per order_id).
INSERT INTO staging.orders_2nf (
	order_id, order_date, order_status,
	customer_id, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (order_id)
	order_id, order_date, order_status,
	customer_id, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY order_id, order_date DESC;

-- Move product-level facts (one row per product_sku).
-- ORDER BY order_date DESC picks the latest canonical name and catalog price
-- (e.g. SKU-204 = 'Thermal Receipt Printer 80mm' at $199.00, SKU-101 = $129.00).
INSERT INTO staging.products_2nf (
	product_sku, product_name, category_name, category_description, catalog_price
)
SELECT DISTINCT ON (product_sku)
	product_sku, product_name, category_name, category_description, catalog_price
FROM staging.sales_1nf
ORDER BY product_sku, order_date DESC, catalog_price DESC;

-- Move order-line facts (one row per (order_id, product_sku)).
INSERT INTO staging.order_items_2nf (order_id, product_sku, quantity, unit_price, notes)
SELECT order_id, product_sku, quantity, unit_price, notes
FROM staging.sales_1nf;
