-- Migration 001: Load a year of messy flat sales data into staging.flat_sales.
--
-- This table intentionally mimics a spreadsheet export from Stockroom's clients
-- (one row per order line, repeating customer, product, and category facts on
-- every row, plus a few multi-product cells that break 1NF).
--
-- Next migrations (002, 003, 004) will normalize this data step by step into
-- 1NF, 2NF, and 3NF tenant-scoped tables.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
	row_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	order_id TEXT NOT NULL,
	order_date DATE NOT NULL,
	order_status TEXT NOT NULL,
	customer_id TEXT NOT NULL,
	customer_name TEXT NOT NULL,
	customer_email TEXT NOT NULL,
	customer_city TEXT NOT NULL,
	product_sku TEXT NOT NULL,
	product_name TEXT NOT NULL,
	category_name TEXT NOT NULL,
	category_description TEXT NOT NULL,
	catalog_price NUMERIC(10, 2) NOT NULL,
	unit_price NUMERIC(10, 2) NOT NULL,
	quantity INTEGER NOT NULL,
	line_total NUMERIC(10, 2) NOT NULL,
	notes TEXT
);

-- Seed 12 full months of wholesale/retail distributor sales (Dec 2025 - Nov 2026).
-- Deliberate spreadsheet flaws planted for teaching normalization:
--   1. Multi-product cells (1NF violation): rows on ORD-1014, ORD-1029, ORD-1041, ORD-1052.
--   2. Partial update / conflicting city (update anomaly): C-103 "Ayesha Traders"
--      shows 'Lahore' on older rows and 'Karachi' on newer rows after moving.
--   3. Inconsistent product rename & catalog price (update anomaly): SKU-204
--      appears as both 'Thermal Printer 80mm' ($185.00) and 'Thermal Receipt Printer 80mm' ($199.00).
--   4. Single-order customer (delete anomaly target): C-112 "Quetta Fresh Foods"
--      has only one row (ORD-1056); deleting it erases all record of the customer.
--   5. Historical price vs catalog price: SKU-101 catalog_price changed mid-year from
--      $120.00 to $129.00, while older lines kept the actual unit_price paid.
INSERT INTO staging.flat_sales (
	order_id, order_date, order_status,
	customer_id, customer_name, customer_email, customer_city,
	product_sku, product_name, category_name, category_description,
	catalog_price, unit_price, quantity, line_total, notes
) VALUES
	-- December 2025
	('ORD-1001', '2025-12-03', 'delivered', 'C-101', 'Crescent Mart', 'orders@crescentmart.example', 'Karachi', 'SKU-101', 'Barcode Scanner Handheld', 'Hardware', 'POS scanners, printers, scales, and terminals', 120.00, 120.00, 3, 360.00, 'Initial POS rollout'),
	('ORD-1001', '2025-12-03', 'delivered', 'C-101', 'Crescent Mart', 'orders@crescentmart.example', 'Karachi', 'SKU-301', 'Thermal Label Roll (10-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 24.00, 24.00, 5, 120.00, NULL),
	('ORD-1002', '2025-12-08', 'delivered', 'C-102', 'Indus Wholesale', 'buying@induswholesale.example', 'Lahore', 'SKU-204', 'Thermal Printer 80mm', 'Hardware', 'POS scanners, printers, scales, and terminals', 185.00, 185.00, 2, 370.00, 'Main warehouse'),
	('ORD-1002', '2025-12-08', 'delivered', 'C-102', 'Indus Wholesale', 'buying@induswholesale.example', 'Lahore', 'SKU-302', 'Receipt Paper Roll 80mm (20-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 32.00, 32.00, 4, 128.00, NULL),
	('ORD-1003', '2025-12-14', 'delivered', 'C-103', 'Ayesha Traders', 'ap@ayeshatraders.example', 'Lahore', 'SKU-401', 'Warehouse Rack Heavy Duty', 'Storage', 'Shelving, bins, pallets, and totes', 210.00, 210.00, 4, 840.00, 'Before branch move'),
	('ORD-1003', '2025-12-14', 'delivered', 'C-103', 'Ayesha Traders', 'ap@ayeshatraders.example', 'Lahore', 'SKU-402', 'Stackable Crate 40L', 'Storage', 'Shelving, bins, pallets, and totes', 18.00, 18.00, 20, 360.00, NULL),
	('ORD-1004', '2025-12-19', 'delivered', 'C-104', 'Margalla Grocers', 'stock@margallagrocers.example', 'Islamabad', 'SKU-501', 'POS Cloud Plan (Annual)', 'Software', 'Annual licenses and add-on modules', 480.00, 480.00, 1, 480.00, 'Annual renewal'),
	('ORD-1005', '2025-12-27', 'delivered', 'C-105', 'Saddar Electronics', 'ops@saddarelec.example', 'Karachi', 'SKU-102', 'Wireless QR Scanner', 'Hardware', 'POS scanners, printers, scales, and terminals', 145.00, 145.00, 2, 290.00, NULL),

	-- January 2026
	('ORD-1006', '2026-01-05', 'delivered', 'C-106', 'Ravi Pharmacy', 'procurement@ravipharmacy.example', 'Lahore', 'SKU-201', 'Digital Counter Scale 30kg', 'Hardware', 'POS scanners, printers, scales, and terminals', 165.00, 165.00, 2, 330.00, NULL),
	('ORD-1006', '2026-01-05', 'delivered', 'C-106', 'Ravi Pharmacy', 'procurement@ravipharmacy.example', 'Lahore', 'SKU-301', 'Thermal Label Roll (10-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 24.00, 24.00, 6, 144.00, NULL),
	('ORD-1007', '2026-01-11', 'delivered', 'C-107', 'Chenab Superstore', 'supply@chenabsuper.example', 'Faisalabad', 'SKU-401', 'Warehouse Rack Heavy Duty', 'Storage', 'Shelving, bins, pallets, and totes', 210.00, 200.00, 6, 1200.00, 'Bulk discount'),
	('ORD-1008', '2026-01-16', 'delivered', 'C-101', 'Crescent Mart', 'orders@crescentmart.example', 'Karachi', 'SKU-302', 'Receipt Paper Roll 80mm (20-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 32.00, 32.00, 10, 320.00, NULL),
	('ORD-1009', '2026-01-22', 'delivered', 'C-108', 'Multan Agro Supply', 'finance@multanagro.example', 'Multan', 'SKU-502', 'Inventory Alerts Add-on (Annual)', 'Software', 'Annual licenses and add-on modules', 180.00, 180.00, 2, 360.00, 'Two outlets'),
	('ORD-1010', '2026-01-29', 'delivered', 'C-103', 'Ayesha Traders', 'ap@ayeshatraders.example', 'Lahore', 'SKU-101', 'Barcode Scanner Handheld', 'Hardware', 'POS scanners, printers, scales, and terminals', 120.00, 120.00, 2, 240.00, NULL),

	-- February 2026
	('ORD-1011', '2026-02-04', 'delivered', 'C-109', 'Peshawar Bazaar', 'hello@peshawarbazaar.example', 'Peshawar', 'SKU-204', 'Thermal Printer 80mm', 'Hardware', 'POS scanners, printers, scales, and terminals', 185.00, 185.00, 3, 555.00, NULL),
	('ORD-1011', '2026-02-04', 'delivered', 'C-109', 'Peshawar Bazaar', 'hello@peshawarbazaar.example', 'Peshawar', 'SKU-302', 'Receipt Paper Roll 80mm (20-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 32.00, 32.00, 8, 256.00, NULL),
	('ORD-1012', '2026-02-10', 'delivered', 'C-102', 'Indus Wholesale', 'buying@induswholesale.example', 'Lahore', 'SKU-403', 'Euro Pallet Plastic', 'Storage', 'Shelving, bins, pallets, and totes', 55.00, 55.00, 12, 660.00, NULL),
	('ORD-1013', '2026-02-15', 'delivered', 'C-110', 'Clifton Books', 'buyer@cliftonbooks.example', 'Karachi', 'SKU-501', 'POS Cloud Plan (Annual)', 'Software', 'Annual licenses and add-on modules', 480.00, 480.00, 1, 480.00, NULL),
	-- 1NF violation #1: multiple products in one cell
	('ORD-1014', '2026-02-20', 'delivered', 'C-104', 'Margalla Grocers', 'stock@margallagrocers.example', 'Islamabad', 'SKU-101, SKU-301', 'Barcode Scanner Handheld, Thermal Label Roll (10-pack)', 'Hardware, Consumables', 'Mixed order entered on one spreadsheet line', 144.00, 144.00, 2, 288.00, 'MULTI-PRODUCT CELL: bundle typed manually'),
	('ORD-1015', '2026-02-25', 'delivered', 'C-105', 'Saddar Electronics', 'ops@saddarelec.example', 'Karachi', 'SKU-303', 'Shipping Tape Carton (36-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 42.00, 42.00, 5, 210.00, NULL),

	-- March 2026
	('ORD-1016', '2026-03-03', 'delivered', 'C-106', 'Ravi Pharmacy', 'procurement@ravipharmacy.example', 'Lahore', 'SKU-501', 'POS Cloud Plan (Annual)', 'Software', 'Annual licenses and add-on modules', 480.00, 450.00, 1, 450.00, 'Early renewal promo'),
	('ORD-1017', '2026-03-09', 'delivered', 'C-107', 'Chenab Superstore', 'supply@chenabsuper.example', 'Faisalabad', 'SKU-402', 'Stackable Crate 40L', 'Storage', 'Shelving, bins, pallets, and totes', 18.00, 18.00, 30, 540.00, NULL),
	('ORD-1017', '2026-03-09', 'delivered', 'C-107', 'Chenab Superstore', 'supply@chenabsuper.example', 'Faisalabad', 'SKU-403', 'Euro Pallet Plastic', 'Storage', 'Shelving, bins, pallets, and totes', 55.00, 52.00, 10, 520.00, NULL),
	('ORD-1018', '2026-03-14', 'delivered', 'C-101', 'Crescent Mart', 'orders@crescentmart.example', 'Karachi', 'SKU-201', 'Digital Counter Scale 30kg', 'Hardware', 'POS scanners, printers, scales, and terminals', 165.00, 165.00, 3, 495.00, NULL),
	('ORD-1019', '2026-03-21', 'delivered', 'C-108', 'Multan Agro Supply', 'finance@multanagro.example', 'Multan', 'SKU-301', 'Thermal Label Roll (10-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 24.00, 24.00, 15, 360.00, NULL),
	('ORD-1020', '2026-03-27', 'delivered', 'C-111', 'Hyderabad Spices', 'accounts@hydspices.example', 'Hyderabad', 'SKU-102', 'Wireless QR Scanner', 'Hardware', 'POS scanners, printers, scales, and terminals', 145.00, 145.00, 2, 290.00, NULL),

	-- April 2026 (SKU-204 renamed + repriced, C-103 still listed as Lahore in one row)
	('ORD-1021', '2026-04-02', 'delivered', 'C-103', 'Ayesha Traders', 'ap@ayeshatraders.example', 'Lahore', 'SKU-302', 'Receipt Paper Roll 80mm (20-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 32.00, 32.00, 10, 320.00, 'Old address copied forward'),
	('ORD-1022', '2026-04-08', 'delivered', 'C-102', 'Indus Wholesale', 'buying@induswholesale.example', 'Lahore', 'SKU-204', 'Thermal Receipt Printer 80mm', 'Hardware', 'POS scanners, printers, scales, and terminals', 199.00, 199.00, 3, 597.00, 'Catalog rename + price update'),
	('ORD-1022', '2026-04-08', 'delivered', 'C-102', 'Indus Wholesale', 'buying@induswholesale.example', 'Lahore', 'SKU-303', 'Shipping Tape Carton (36-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 42.00, 42.00, 6, 252.00, NULL),
	('ORD-1023', '2026-04-14', 'delivered', 'C-109', 'Peshawar Bazaar', 'hello@peshawarbazaar.example', 'Peshawar', 'SKU-401', 'Warehouse Rack Heavy Duty', 'Storage', 'Shelving, bins, pallets, and totes', 210.00, 210.00, 5, 1050.00, NULL),
	('ORD-1024', '2026-04-19', 'delivered', 'C-104', 'Margalla Grocers', 'stock@margallagrocers.example', 'Islamabad', 'SKU-101', 'Barcode Scanner Handheld', 'Hardware', 'POS scanners, printers, scales, and terminals', 120.00, 120.00, 4, 480.00, NULL),
	('ORD-1025', '2026-04-26', 'delivered', 'C-110', 'Clifton Books', 'buyer@cliftonbooks.example', 'Karachi', 'SKU-301', 'Thermal Label Roll (10-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 24.00, 24.00, 8, 192.00, NULL),

	-- May 2026 (C-103 moved to Karachi — partial update anomaly!)
	('ORD-1026', '2026-05-03', 'delivered', 'C-103', 'Ayesha Traders', 'ap@ayeshatraders.example', 'Karachi', 'SKU-204', 'Thermal Receipt Printer 80mm', 'Hardware', 'POS scanners, printers, scales, and terminals', 199.00, 199.00, 2, 398.00, 'Relocated to Karachi warehouse'),
	('ORD-1027', '2026-05-09', 'delivered', 'C-105', 'Saddar Electronics', 'ops@saddarelec.example', 'Karachi', 'SKU-502', 'Inventory Alerts Add-on (Annual)', 'Software', 'Annual licenses and add-on modules', 180.00, 180.00, 1, 180.00, NULL),
	('ORD-1028', '2026-05-15', 'delivered', 'C-106', 'Ravi Pharmacy', 'procurement@ravipharmacy.example', 'Lahore', 'SKU-303', 'Shipping Tape Carton (36-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 42.00, 40.00, 10, 400.00, 'Repeat order discount'),
	-- 1NF violation #2: multiple products in one cell
	('ORD-1029', '2026-05-21', 'delivered', 'C-107', 'Chenab Superstore', 'supply@chenabsuper.example', 'Faisalabad', 'SKU-301, SKU-302, SKU-303', 'Thermal Label Roll (10-pack), Receipt Paper Roll 80mm (20-pack), Shipping Tape Carton (36-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 98.00, 98.00, 3, 294.00, 'MULTI-PRODUCT CELL: consumables restock'),
	('ORD-1030', '2026-05-28', 'delivered', 'C-101', 'Crescent Mart', 'orders@crescentmart.example', 'Karachi', 'SKU-402', 'Stackable Crate 40L', 'Storage', 'Shelving, bins, pallets, and totes', 18.00, 18.00, 25, 450.00, NULL),

	-- June 2026 (SKU-101 catalog price increases from $120 to $129)
	('ORD-1031', '2026-06-04', 'delivered', 'C-108', 'Multan Agro Supply', 'finance@multanagro.example', 'Multan', 'SKU-101', 'Barcode Scanner Handheld', 'Hardware', 'POS scanners, printers, scales, and terminals', 129.00, 129.00, 3, 387.00, 'New catalog price effective June'),
	('ORD-1031', '2026-06-04', 'delivered', 'C-108', 'Multan Agro Supply', 'finance@multanagro.example', 'Multan', 'SKU-204', 'Thermal Printer 80mm', 'Hardware', 'POS scanners, printers, scales, and terminals', 185.00, 185.00, 1, 185.00, 'Old name/price copied by sales rep'),
	('ORD-1032', '2026-06-11', 'delivered', 'C-102', 'Indus Wholesale', 'buying@induswholesale.example', 'Lahore', 'SKU-501', 'POS Cloud Plan (Annual)', 'Software', 'Annual licenses and add-on modules', 480.00, 480.00, 2, 960.00, 'HQ + depot'),
	('ORD-1033', '2026-06-17', 'delivered', 'C-111', 'Hyderabad Spices', 'accounts@hydspices.example', 'Hyderabad', 'SKU-201', 'Digital Counter Scale 30kg', 'Hardware', 'POS scanners, printers, scales, and terminals', 165.00, 165.00, 4, 660.00, NULL),
	('ORD-1034', '2026-06-24', 'delivered', 'C-103', 'Ayesha Traders', 'ap@ayeshatraders.example', 'Karachi', 'SKU-403', 'Euro Pallet Plastic', 'Storage', 'Shelving, bins, pallets, and totes', 55.00, 55.00, 15, 825.00, NULL),
	('ORD-1035', '2026-06-29', 'delivered', 'C-109', 'Peshawar Bazaar', 'hello@peshawarbazaar.example', 'Peshawar', 'SKU-102', 'Wireless QR Scanner', 'Hardware', 'POS scanners, printers, scales, and terminals', 145.00, 140.00, 4, 560.00, NULL),

	-- July 2026
	('ORD-1036', '2026-07-05', 'delivered', 'C-104', 'Margalla Grocers', 'stock@margallagrocers.example', 'Islamabad', 'SKU-302', 'Receipt Paper Roll 80mm (20-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 32.00, 32.00, 12, 384.00, NULL),
	('ORD-1036', '2026-07-05', 'delivered', 'C-104', 'Margalla Grocers', 'stock@margallagrocers.example', 'Islamabad', 'SKU-402', 'Stackable Crate 40L', 'Storage', 'Shelving, bins, pallets, and totes', 18.00, 18.00, 18, 324.00, NULL),
	('ORD-1037', '2026-07-12', 'delivered', 'C-105', 'Saddar Electronics', 'ops@saddarelec.example', 'Karachi', 'SKU-204', 'Thermal Receipt Printer 80mm', 'Hardware', 'POS scanners, printers, scales, and terminals', 199.00, 199.00, 4, 796.00, NULL),
	('ORD-1038', '2026-07-18', 'delivered', 'C-110', 'Clifton Books', 'buyer@cliftonbooks.example', 'Karachi', 'SKU-101', 'Barcode Scanner Handheld', 'Hardware', 'POS scanners, printers, scales, and terminals', 129.00, 129.00, 2, 258.00, NULL),
	('ORD-1039', '2026-07-24', 'delivered', 'C-101', 'Crescent Mart', 'orders@crescentmart.example', 'Karachi', 'SKU-502', 'Inventory Alerts Add-on (Annual)', 'Software', 'Annual licenses and add-on modules', 180.00, 180.00, 3, 540.00, '3 branches'),
	('ORD-1040', '2026-07-30', 'delivered', 'C-106', 'Ravi Pharmacy', 'procurement@ravipharmacy.example', 'Lahore', 'SKU-301', 'Thermal Label Roll (10-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 24.00, 24.00, 12, 288.00, NULL),

	-- August 2026
	-- 1NF violation #3: multiple products in one cell
	('ORD-1041', '2026-08-04', 'delivered', 'C-102', 'Indus Wholesale', 'buying@induswholesale.example', 'Lahore', 'SKU-401, SKU-402', 'Warehouse Rack Heavy Duty, Stackable Crate 40L', 'Storage', 'Shelving, bins, pallets, and totes', 228.00, 228.00, 5, 1140.00, 'MULTI-PRODUCT CELL: storage combo'),
	('ORD-1042', '2026-08-11', 'delivered', 'C-107', 'Chenab Superstore', 'supply@chenabsuper.example', 'Faisalabad', 'SKU-204', 'Thermal Receipt Printer 80mm', 'Hardware', 'POS scanners, printers, scales, and terminals', 199.00, 195.00, 5, 975.00, NULL),
	('ORD-1043', '2026-08-16', 'delivered', 'C-108', 'Multan Agro Supply', 'finance@multanagro.example', 'Multan', 'SKU-401', 'Warehouse Rack Heavy Duty', 'Storage', 'Shelving, bins, pallets, and totes', 210.00, 210.00, 3, 630.00, NULL),
	('ORD-1043', '2026-08-16', 'delivered', 'C-108', 'Multan Agro Supply', 'finance@multanagro.example', 'Multan', 'SKU-403', 'Euro Pallet Plastic', 'Storage', 'Shelving, bins, pallets, and totes', 55.00, 55.00, 8, 440.00, NULL),
	('ORD-1044', '2026-08-22', 'delivered', 'C-103', 'Ayesha Traders', 'ap@ayeshatraders.example', 'Karachi', 'SKU-501', 'POS Cloud Plan (Annual)', 'Software', 'Annual licenses and add-on modules', 480.00, 480.00, 1, 480.00, NULL),
	('ORD-1045', '2026-08-28', 'delivered', 'C-111', 'Hyderabad Spices', 'accounts@hydspices.example', 'Hyderabad', 'SKU-302', 'Receipt Paper Roll 80mm (20-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 32.00, 32.00, 9, 288.00, NULL),

	-- September 2026
	('ORD-1046', '2026-09-03', 'delivered', 'C-109', 'Peshawar Bazaar', 'hello@peshawarbazaar.example', 'Peshawar', 'SKU-201', 'Digital Counter Scale 30kg', 'Hardware', 'POS scanners, printers, scales, and terminals', 165.00, 165.00, 2, 330.00, NULL),
	('ORD-1046', '2026-09-03', 'delivered', 'C-109', 'Peshawar Bazaar', 'hello@peshawarbazaar.example', 'Peshawar', 'SKU-303', 'Shipping Tape Carton (36-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 42.00, 42.00, 7, 294.00, NULL),
	('ORD-1047', '2026-09-09', 'delivered', 'C-101', 'Crescent Mart', 'orders@crescentmart.example', 'Karachi', 'SKU-101', 'Barcode Scanner Handheld', 'Hardware', 'POS scanners, printers, scales, and terminals', 129.00, 129.00, 5, 645.00, 'Second store opening'),
	('ORD-1048', '2026-09-15', 'delivered', 'C-104', 'Margalla Grocers', 'stock@margallagrocers.example', 'Islamabad', 'SKU-204', 'Thermal Receipt Printer 80mm', 'Hardware', 'POS scanners, printers, scales, and terminals', 199.00, 199.00, 2, 398.00, NULL),
	('ORD-1049', '2026-09-21', 'delivered', 'C-105', 'Saddar Electronics', 'ops@saddarelec.example', 'Karachi', 'SKU-402', 'Stackable Crate 40L', 'Storage', 'Shelving, bins, pallets, and totes', 18.00, 18.00, 15, 270.00, NULL),
	('ORD-1050', '2026-09-28', 'delivered', 'C-110', 'Clifton Books', 'buyer@cliftonbooks.example', 'Karachi', 'SKU-502', 'Inventory Alerts Add-on (Annual)', 'Software', 'Annual licenses and add-on modules', 180.00, 180.00, 1, 180.00, NULL),

	-- October 2026
	('ORD-1051', '2026-10-04', 'delivered', 'C-106', 'Ravi Pharmacy', 'procurement@ravipharmacy.example', 'Lahore', 'SKU-102', 'Wireless QR Scanner', 'Hardware', 'POS scanners, printers, scales, and terminals', 145.00, 145.00, 3, 435.00, NULL),
	-- 1NF violation #4: multiple products in one cell
	('ORD-1052', '2026-10-10', 'delivered', 'C-103', 'Ayesha Traders', 'ap@ayeshatraders.example', 'Karachi', 'SKU-102, SKU-204', 'Wireless QR Scanner, Thermal Receipt Printer 80mm', 'Hardware', 'POS scanners, printers, scales, and terminals', 344.00, 344.00, 2, 688.00, 'MULTI-PRODUCT CELL: starter kit'),
	('ORD-1053', '2026-10-16', 'delivered', 'C-107', 'Chenab Superstore', 'supply@chenabsuper.example', 'Faisalabad', 'SKU-501', 'POS Cloud Plan (Annual)', 'Software', 'Annual licenses and add-on modules', 480.00, 480.00, 2, 960.00, NULL),
	('ORD-1054', '2026-10-22', 'delivered', 'C-102', 'Indus Wholesale', 'buying@induswholesale.example', 'Lahore', 'SKU-301', 'Thermal Label Roll (10-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 24.00, 22.00, 20, 440.00, 'Volume pricing'),
	('ORD-1055', '2026-10-29', 'delivered', 'C-108', 'Multan Agro Supply', 'finance@multanagro.example', 'Multan', 'SKU-303', 'Shipping Tape Carton (36-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 42.00, 42.00, 8, 336.00, NULL),

	-- November 2026 (single-order customer C-112 for delete anomaly demo)
	('ORD-1056', '2026-11-04', 'pending', 'C-112', 'Quetta Fresh Foods', 'hello@quettafresh.example', 'Quetta', 'SKU-201', 'Digital Counter Scale 30kg', 'Hardware', 'POS scanners, printers, scales, and terminals', 165.00, 165.00, 1, 165.00, 'Only order for this customer'),
	('ORD-1057', '2026-11-09', 'shipped', 'C-101', 'Crescent Mart', 'orders@crescentmart.example', 'Karachi', 'SKU-302', 'Receipt Paper Roll 80mm (20-pack)', 'Consumables', 'Paper rolls, labels, ink ribbons, and tape', 32.00, 32.00, 14, 448.00, NULL),
	('ORD-1057', '2026-11-09', 'shipped', 'C-101', 'Crescent Mart', 'orders@crescentmart.example', 'Karachi', 'SKU-401', 'Warehouse Rack Heavy Duty', 'Storage', 'Shelving, bins, pallets, and totes', 210.00, 210.00, 2, 420.00, NULL),
	('ORD-1058', '2026-11-14', 'shipped', 'C-111', 'Hyderabad Spices', 'accounts@hydspices.example', 'Hyderabad', 'SKU-101', 'Barcode Scanner Handheld', 'Hardware', 'POS scanners, printers, scales, and terminals', 129.00, 129.00, 3, 387.00, NULL),
	('ORD-1059', '2026-11-20', 'paid', 'C-104', 'Margalla Grocers', 'stock@margallagrocers.example', 'Islamabad', 'SKU-403', 'Euro Pallet Plastic', 'Storage', 'Shelving, bins, pallets, and totes', 55.00, 55.00, 10, 550.00, NULL),
	('ORD-1060', '2026-11-26', 'paid', 'C-109', 'Peshawar Bazaar', 'hello@peshawarbazaar.example', 'Peshawar', 'SKU-502', 'Inventory Alerts Add-on (Annual)', 'Software', 'Annual licenses and add-on modules', 180.00, 180.00, 2, 360.00, NULL);
