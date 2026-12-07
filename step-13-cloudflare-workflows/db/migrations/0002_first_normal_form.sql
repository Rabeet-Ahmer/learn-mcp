-- Migration 0002: First Normal Form (1NF).
-- Rule: Every cell holds one atomic value, there are no repeating groups,
-- and each row is uniquely identified by a primary key (org_id, order_ref, line_number).

CREATE TABLE staging.sales_1nf (
  org_id TEXT NOT NULL,
  order_ref TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(12, 2) NOT NULL CHECK (unit_price >= 0),
  line_total NUMERIC(12, 2) NOT NULL,
  PRIMARY KEY (org_id, order_ref, line_number)
);

WITH expanded AS (
  SELECT
    f.row_id,
    f.org_id,
    f.order_ref,
    f.order_date,
    f.order_status,
    f.customer_name,
    f.customer_email,
    f.customer_city,
    btrim(item.sku) AS product_sku,
    btrim(item.pname) AS product_name,
    btrim(item.cname) AS category_name,
    btrim(item.qty)::INTEGER AS quantity,
    btrim(item.price)::NUMERIC(12, 2) AS unit_price,
    item.item_pos
  FROM staging.flat_sales AS f
  CROSS JOIN LATERAL unnest(
    string_to_array(f.product_sku, ','),
    string_to_array(f.product_name, ','),
    string_to_array(f.category_name, ','),
    string_to_array(f.quantity, ','),
    string_to_array(f.unit_price, ',')
  ) WITH ORDINALITY AS item(sku, pname, cname, qty, price, item_pos)
)
INSERT INTO staging.sales_1nf (
  org_id, order_ref, line_number,
  order_date, order_status,
  customer_name, customer_email, customer_city,
  product_sku, product_name, category_name,
  quantity, unit_price, line_total
)
SELECT
  org_id,
  order_ref,
  ROW_NUMBER() OVER (PARTITION BY org_id, order_ref ORDER BY row_id, item_pos) AS line_number,
  order_date,
  order_status,
  customer_name,
  customer_email,
  customer_city,
  product_sku,
  product_name,
  category_name,
  quantity,
  unit_price,
  (quantity * unit_price)::NUMERIC(12, 2) AS line_total
FROM expanded;
