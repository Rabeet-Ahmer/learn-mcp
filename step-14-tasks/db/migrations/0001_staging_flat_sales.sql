-- Migration 0001: Unnormalized flat sales spreadsheet in staging.flat_sales.
-- Deliberately preserves repeating customer/product facts, multi-product cells,
-- and inconsistent customer cities to demonstrate update, insert, and delete anomalies.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  row_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id TEXT NOT NULL,
  order_ref TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  quantity TEXT NOT NULL,
  unit_price TEXT NOT NULL,
  line_total NUMERIC(12, 2) NOT NULL
);

INSERT INTO staging.flat_sales (
  org_id, order_ref, order_date, order_status,
  customer_name, customer_email, customer_city,
  product_sku, product_name, category_name,
  quantity, unit_price, line_total
) VALUES
  ('org_demo_stockroom', 'ORD-2025-101', '2025-12-05', 'delivered', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi', 'GRN-001', 'Basmati Rice 25kg', 'Grains', '10', '4200.00', 42000.00),
  ('org_demo_stockroom', 'ORD-2025-101', '2025-12-05', 'delivered', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi', 'OIL-002', 'Cooking Oil 5L', 'Oils & Fats', '8', '2800.00', 22400.00),
  ('org_demo_stockroom', 'ORD-2025-102', '2025-12-18', 'delivered', 'Lahore Grocers', 'buying@lahoregrocers.pk', 'Lahore', 'GRN-006', 'Wheat Flour 50kg', 'Grains', '12', '6200.00', 74400.00),
  ('org_demo_stockroom', 'ORD-2026-001', '2026-01-11', 'delivered', 'Islamabad Mart', 'supply@isbmart.pk', 'Islamabad', 'BEV-005', 'Black Tea Bulk 10kg', 'Beverages', '4', '8900.00', 35600.00),
  ('org_demo_stockroom', 'ORD-2026-002', '2026-01-24', 'delivered', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi', 'PUL-004', 'Split Lentils 20kg', 'Pulses', '6', '5100.00', 30600.00),
  ('org_demo_stockroom', 'ORD-2026-003', '2026-02-07', 'delivered', 'Faisalabad Wholesale', 'procurement@fsdwholesale.pk', 'Faisalabad', 'SPC-003', 'Red Chilli Powder 5kg', 'Spices', '5', '3200.00', 16000.00),
  -- Multi-product cell (violates 1NF: multiple products/quantities/prices in single cells)
  ('org_demo_stockroom', 'ORD-2026-004', '2026-02-14', 'delivered', 'Islamabad Mart', 'supply@isbmart.pk', 'Islamabad', 'GRN-001, OIL-002', 'Basmati Rice 25kg, Cooking Oil 5L', 'Grains, Oils & Fats', '5, 4', '4500.00, 2800.00', 33700.00),
  ('org_demo_stockroom', 'ORD-2026-005', '2026-03-10', 'delivered', 'Lahore Grocers', 'buying@lahoregrocers.pk', 'Lahore', 'BEV-005', 'Black Tea Bulk 10kg', 'Beverages', '6', '8900.00', 53400.00),
  ('org_demo_stockroom', 'ORD-2026-006', '2026-04-03', 'delivered', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi', 'GRN-001', 'Basmati Rice 25kg', 'Grains', '15', '4500.00', 67500.00),
  ('org_demo_stockroom', 'ORD-2026-007', '2026-05-15', 'delivered', 'Quetta Traders', 'stock@quettatraders.pk', 'Quetta', 'GRN-006', 'Wheat Flour 50kg', 'Grains', '9', '6200.00', 55800.00),
  ('org_demo_stockroom', 'ORD-2026-008', '2026-06-09', 'delivered', 'Faisalabad Wholesale', 'procurement@fsdwholesale.pk', 'Faisalabad', 'OIL-002', 'Cooking Oil 5L', 'Oils & Fats', '14', '2800.00', 39200.00),
  -- Multi-product cell (violates 1NF)
  ('org_demo_stockroom', 'ORD-2026-009', '2026-06-22', 'delivered', 'Quetta Traders', 'stock@quettatraders.pk', 'Quetta', 'SPC-003, PUL-004', 'Red Chilli Powder 5kg, Split Lentils 20kg', 'Spices, Pulses', '4, 3', '3200.00, 5100.00', 28100.00),
  ('org_demo_stockroom', 'ORD-2026-010', '2026-07-19', 'delivered', 'Lahore Grocers', 'buying@lahoregrocers.pk', 'Lahore', 'GRN-001', 'Basmati Rice 25kg', 'Grains', '20', '4500.00', 90000.00),
  -- Update anomaly: Karachi Foods moved warehouse/office to Lahore on this row, while earlier rows still say Karachi
  ('org_demo_stockroom', 'ORD-2026-011', '2026-08-12', 'delivered', 'Karachi Foods', 'orders@karachifoods.pk', 'Lahore', 'BEV-005', 'Black Tea Bulk 10kg', 'Beverages', '7', '8900.00', 62300.00),
  ('org_demo_stockroom', 'ORD-2026-012', '2026-09-04', 'shipped', 'Islamabad Mart', 'supply@isbmart.pk', 'Islamabad', 'PUL-004', 'Split Lentils 20kg', 'Pulses', '10', '5100.00', 51000.00),
  ('org_demo_stockroom', 'ORD-2026-013', '2026-10-11', 'confirmed', 'Faisalabad Wholesale', 'procurement@fsdwholesale.pk', 'Faisalabad', 'GRN-006', 'Wheat Flour 50kg', 'Grains', '11', '6200.00', 68200.00),
  ('org_demo_stockroom', 'ORD-2026-014', '2026-11-08', 'pending', 'Karachi Foods', 'orders@karachifoods.pk', 'Lahore', 'OIL-002', 'Cooking Oil 5L', 'Oils & Fats', '12', '2800.00', 33600.00),
  ('org_demo_stockroom', 'ORD-2026-015', '2026-11-18', 'cancelled', 'Quetta Traders', 'stock@quettatraders.pk', 'Quetta', 'SPC-003', 'Red Chilli Powder 5kg', 'Spices', '2', '3200.00', 6400.00);
