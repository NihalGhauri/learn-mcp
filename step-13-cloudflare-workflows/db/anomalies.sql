-- Anomaly demo queries for staging.flat_sales.
-- Safe to read or run: mutating examples are wrapped in BEGIN ... ROLLBACK so
-- your dev branch stays untouched.

-- 0) Quick overview: date range, row count, and multi-product (1NF-breaking) rows.
SELECT
	COUNT(*) AS total_rows,
	COUNT(DISTINCT order_id) AS distinct_orders,
	MIN(order_date) AS first_sale,
	MAX(order_date) AS last_sale
FROM staging.flat_sales;

SELECT row_id, order_id, order_date, product_sku, product_name, line_total
FROM staging.flat_sales
WHERE product_sku LIKE '%,%'
ORDER BY order_date;

-- 1) UPDATE ANOMALY: conflicting facts for the same customer and same product.
--    Because customer_city is repeated on every row, updating only newer rows
--    left Ayesha Traders (C-103) living in two cities at once.
SELECT
	customer_id,
	customer_name,
	ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS cities,
	COUNT(*) AS rows_in_table
FROM staging.flat_sales
GROUP BY customer_id, customer_name
HAVING COUNT(DISTINCT customer_city) > 1;

-- Same problem for SKU-204: two different names and two catalog prices.
SELECT
	product_sku,
	ARRAY_AGG(DISTINCT product_name ORDER BY product_name) AS names,
	ARRAY_AGG(DISTINCT catalog_price ORDER BY catalog_price) AS catalog_prices,
	COUNT(*) AS rows_in_table
FROM staging.flat_sales
WHERE product_sku = 'SKU-204'
GROUP BY product_sku;

-- 2) INSERT ANOMALY: you cannot add a new product (or customer) without an order.
--    This INSERT fails because order_id, order_date, customer_* etc. are NOT NULL.
--    (Wrapped in a rolled-back savepoint/transaction when testing.)
--
-- INSERT INTO staging.flat_sales (product_sku, product_name, category_name, category_description, catalog_price)
-- VALUES ('SKU-999', 'Smart Pallet Scale', 'Hardware', 'POS scanners, printers, scales, and terminals', 399.00);
-- ERROR: null value in column "order_id" of relation "flat_sales" violates not-null constraint

-- 3) DELETE ANOMALY: deleting one mistaken/cancelled order erases the customer.
--    Customer C-112 ("Quetta Fresh Foods") only appears in ORD-1056.
SELECT row_id, order_id, order_date, order_status, customer_id, customer_name, customer_email, customer_city
FROM staging.flat_sales
WHERE customer_id = 'C-112';

-- Inside a rolled-back transaction: after deleting ORD-1056, C-112 vanishes completely.
-- BEGIN;
--   DELETE FROM staging.flat_sales WHERE order_id = 'ORD-1056';
--   SELECT COUNT(*) FROM staging.flat_sales WHERE customer_id = 'C-112';  -- returns 0!
-- ROLLBACK;
