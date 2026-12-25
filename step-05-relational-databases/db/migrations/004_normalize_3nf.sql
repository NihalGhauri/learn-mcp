-- Migration 004: Third Normal Form (3NF) + Multi-Tenant Production Schema
--
-- Rule (3NF):
--   Every non-key column must depend on the key, the whole key, and NOTHING BUT
--   the key — no transitive dependencies between non-key columns.
--
-- Columns in staging.*_2nf that broke 3NF:
--   In staging.orders_2nf:
--     - customer_name, customer_email, customer_city depend on customer_id,
--       not directly on order_id. (Update anomaly: C-103 had both 'Lahore' and 'Karachi'!)
--   In staging.products_2nf:
--     - category_description depends on category_name, not directly on product_sku.
--
-- Deliberate exception to 3NF (copy on purpose):
--   order_items.unit_price stays on each order line even though products.catalog_price
--   exists. It records the price AT THE TIME OF SALE so future catalog price changes
--   never rewrite historical invoices.
--
-- Multi-tenancy (book lesson 19.7):
--   Every row belongs to a company via org_id. Every primary key and every foreign
--   key includes org_id, so Postgres itself refuses to link one company's order
--   to another company's customer or product.
--
-- Sample data is loaded into the demo company ('demo-org'). Use `npm run seed:company`
-- to copy it into your own signed-in company's org_id.

CREATE TABLE IF NOT EXISTS public.customers (
	org_id TEXT NOT NULL,
	customer_id TEXT NOT NULL,
	name TEXT NOT NULL CHECK (length(trim(name)) > 0),
	email TEXT NOT NULL CHECK (email LIKE '%@%'),
	city TEXT NOT NULL CHECK (length(trim(city)) > 0),
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	PRIMARY KEY (org_id, customer_id),
	UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS public.categories (
	org_id TEXT NOT NULL,
	category_id TEXT NOT NULL,
	name TEXT NOT NULL CHECK (length(trim(name)) > 0),
	description TEXT NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	PRIMARY KEY (org_id, category_id),
	UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS public.products (
	org_id TEXT NOT NULL,
	product_id TEXT NOT NULL,
	category_id TEXT NOT NULL,
	sku TEXT NOT NULL CHECK (length(trim(sku)) > 0),
	name TEXT NOT NULL CHECK (length(trim(name)) > 0),
	catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price >= 0),
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	PRIMARY KEY (org_id, product_id),
	UNIQUE (org_id, sku),
	FOREIGN KEY (org_id, category_id)
		REFERENCES public.categories (org_id, category_id)
		ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.orders (
	org_id TEXT NOT NULL,
	order_id TEXT NOT NULL,
	customer_id TEXT NOT NULL,
	order_date DATE NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'shipped', 'delivered', 'cancelled')),
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	PRIMARY KEY (org_id, order_id),
	-- ON DELETE RESTRICT preserves order history (fixes the delete anomaly).
	FOREIGN KEY (org_id, customer_id)
		REFERENCES public.customers (org_id, customer_id)
		ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.order_items (
	org_id TEXT NOT NULL,
	order_id TEXT NOT NULL,
	product_id TEXT NOT NULL,
	quantity INTEGER NOT NULL CHECK (quantity > 0),
	-- Deliberate copy on purpose: sale price at order time, independent of catalog_price.
	unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
	notes TEXT,
	PRIMARY KEY (org_id, order_id, product_id),
	FOREIGN KEY (org_id, order_id)
		REFERENCES public.orders (org_id, order_id)
		ON DELETE CASCADE,
	FOREIGN KEY (org_id, product_id)
		REFERENCES public.products (org_id, product_id)
		ON DELETE RESTRICT
);

-- Indexes for common company-scoped sales queries.
CREATE INDEX IF NOT EXISTS orders_org_date_idx ON public.orders (org_id, order_date);
CREATE INDEX IF NOT EXISTS orders_org_customer_idx ON public.orders (org_id, customer_id);
CREATE INDEX IF NOT EXISTS products_org_category_idx ON public.products (org_id, category_id);

-- Load normalized sample data into the demo company ('demo-org').
-- Latest row per customer_id ensures C-103 Ayesha Traders gets their current city ('Karachi').
INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (customer_id)
	'demo-org',
	customer_id,
	customer_name,
	customer_email,
	customer_city
FROM staging.orders_2nf
ORDER BY customer_id, order_date DESC, order_id DESC
ON CONFLICT (org_id, customer_id) DO NOTHING;

-- One row per category (fixes transitive dependency category_name -> category_description).
INSERT INTO public.categories (org_id, category_id, name, description)
SELECT DISTINCT ON (category_name)
	'demo-org',
	'CAT-' || upper(regexp_replace(category_name, '[^a-zA-Z0-9]+', '-', 'g')),
	category_name,
	category_description
FROM staging.products_2nf
ORDER BY category_name
ON CONFLICT (org_id, category_id) DO NOTHING;

-- One row per product, linked to its category inside the same org_id.
INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price)
SELECT
	'demo-org',
	p.product_sku,
	c.category_id,
	p.product_sku,
	p.product_name,
	p.catalog_price
FROM staging.products_2nf p
INNER JOIN public.categories c
	ON c.org_id = 'demo-org'
	AND c.name = p.category_name
ON CONFLICT (org_id, product_id) DO NOTHING;

-- Orders now store only order facts + foreign key to customers (no repeated name/email/city).
INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
SELECT
	'demo-org',
	order_id,
	customer_id,
	order_date,
	order_status
FROM staging.orders_2nf
ON CONFLICT (org_id, order_id) DO NOTHING;

-- Order items keep the exact historical unit_price paid at order time.
INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price, notes)
SELECT
	'demo-org',
	order_id,
	product_sku,
	quantity,
	unit_price,
	notes
FROM staging.order_items_2nf
ON CONFLICT (org_id, order_id, product_id) DO NOTHING;
