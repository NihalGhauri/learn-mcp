-- Migration 002: First Normal Form (1NF)
--
-- Rule (1NF):
--   Every cell holds one single atomic value, and there are no repeating groups
--   or comma-separated lists.
--
-- Columns in staging.flat_sales that broke 1NF:
--   - product_sku   (e.g. 'SKU-101, SKU-301' on ORD-1014, ORD-1029, ORD-1041, ORD-1052)
--   - product_name  (comma-separated list of product names in one cell)
--   - category_name (e.g. 'Hardware, Consumables' on ORD-1014)
--
-- Also note: line_total (unit_price * quantity) is derived data, so we stop
-- storing it redundantly and compute it in queries instead.
--
-- Fix:
--   Create staging.sales_1nf with composite primary key (order_id, product_sku),
--   copy the 68 single-product rows as-is, and split the 4 multi-product bundle
--   rows into 9 atomic order lines (77 rows total, same $32,685.00 gross sales).

CREATE TABLE IF NOT EXISTS staging.sales_1nf (
	order_id TEXT NOT NULL,
	product_sku TEXT NOT NULL,
	order_date DATE NOT NULL,
	order_status TEXT NOT NULL,
	customer_id TEXT NOT NULL,
	customer_name TEXT NOT NULL,
	customer_email TEXT NOT NULL,
	customer_city TEXT NOT NULL,
	product_name TEXT NOT NULL,
	category_name TEXT NOT NULL,
	category_description TEXT NOT NULL,
	catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price >= 0),
	unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
	quantity INTEGER NOT NULL CHECK (quantity > 0),
	notes TEXT,
	PRIMARY KEY (order_id, product_sku)
);

-- 1. Copy all 68 single-product rows directly.
INSERT INTO staging.sales_1nf (
	order_id, product_sku, order_date, order_status,
	customer_id, customer_name, customer_email, customer_city,
	product_name, category_name, category_description,
	catalog_price, unit_price, quantity, notes
)
SELECT
	order_id, product_sku, order_date, order_status,
	customer_id, customer_name, customer_email, customer_city,
	product_name, category_name, category_description,
	catalog_price, unit_price, quantity, notes
FROM staging.flat_sales
WHERE product_sku NOT LIKE '%,%';

-- 2. Split the 4 multi-product bundle rows into atomic rows (one SKU per row).
--    Unit prices match the component prices at each order date so totals reconcile
--    to the exact penny with staging.flat_sales ($32,685.00 total).
INSERT INTO staging.sales_1nf (
	order_id, product_sku, order_date, order_status,
	customer_id, customer_name, customer_email, customer_city,
	product_name, category_name, category_description,
	catalog_price, unit_price, quantity, notes
) VALUES
	-- ORD-1014 (was $144 x 2 = $288): SKU-101 ($120) + SKU-301 ($24)
	('ORD-1014', 'SKU-101', '2026-02-20', 'delivered', 'C-104', 'Margalla Grocers', 'stock@margallagrocers.example', 'Islamabad', 'Barcode Scanner Handheld', 'Hardware', 'POS scanners, printers, scales, and terminals', 120.00, 120.00, 2, 'Split from bundle in staging.flat_sales'),
	('ORD-1014', 'SKU-301', '2026-02-20', 'delivered', 'C-104', 'Margalla Grocers', 'stock@margallagrocers.example', 'Islamabad', 'Thermal Label Roll (10-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 24.00, 24.00, 2, 'Split from bundle in staging.flat_sales'),

	-- ORD-1029 (was $98 x 3 = $294): SKU-301 ($24) + SKU-302 ($32) + SKU-303 ($42)
	('ORD-1029', 'SKU-301', '2026-05-21', 'delivered', 'C-107', 'Chenab Superstore', 'supply@chenabsuper.example', 'Faisalabad', 'Thermal Label Roll (10-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 24.00, 24.00, 3, 'Split from bundle in staging.flat_sales'),
	('ORD-1029', 'SKU-302', '2026-05-21', 'delivered', 'C-107', 'Chenab Superstore', 'supply@chenabsuper.example', 'Faisalabad', 'Receipt Paper Roll 80mm (20-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 32.00, 32.00, 3, 'Split from bundle in staging.flat_sales'),
	('ORD-1029', 'SKU-303', '2026-05-21', 'delivered', 'C-107', 'Chenab Superstore', 'supply@chenabsuper.example', 'Faisalabad', 'Shipping Tape Carton (36-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 42.00, 42.00, 3, 'Split from bundle in staging.flat_sales'),

	-- ORD-1041 (was $228 x 5 = $1,140): SKU-401 ($210) + SKU-402 ($18)
	('ORD-1041', 'SKU-401', '2026-08-04', 'delivered', 'C-102', 'Indus Wholesale', 'buying@induswholesale.example', 'Lahore', 'Warehouse Rack Heavy Duty', 'Storage', 'Shelving, bins, pallets, and totes', 210.00, 210.00, 5, 'Split from bundle in staging.flat_sales'),
	('ORD-1041', 'SKU-402', '2026-08-04', 'delivered', 'C-102', 'Indus Wholesale', 'buying@induswholesale.example', 'Lahore', 'Stackable Crate 40L', 'Storage', 'Shelving, bins, pallets, and totes', 18.00, 18.00, 5, 'Split from bundle in staging.flat_sales'),

	-- ORD-1052 (was $344 x 2 = $688): SKU-102 ($145) + SKU-204 ($199)
	('ORD-1052', 'SKU-102', '2026-10-10', 'delivered', 'C-103', 'Ayesha Traders', 'ap@ayeshatraders.example', 'Karachi', 'Wireless QR Scanner', 'Hardware', 'POS scanners, printers, scales, and terminals', 145.00, 145.00, 2, 'Split from bundle in staging.flat_sales'),
	('ORD-1052', 'SKU-204', '2026-10-10', 'delivered', 'C-103', 'Ayesha Traders', 'ap@ayeshatraders.example', 'Karachi', 'Thermal Receipt Printer 80mm', 'Hardware', 'POS scanners, printers, scales, and terminals', 199.00, 199.00, 2, 'Split from bundle in staging.flat_sales');
