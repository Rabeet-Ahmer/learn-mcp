-- Migration 0003: Second Normal Form (2NF).
-- Rule: Every non-key column must depend on the ENTIRE composite key (org_id, order_ref, line_number).
-- Order header columns (order_date, order_status, customer_*) depend only on (org_id, order_ref),
-- so they move into staging.orders_2nf, while line-level facts stay in staging.order_lines_2nf.

CREATE TABLE staging.orders_2nf (
  org_id TEXT NOT NULL,
  order_ref TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  PRIMARY KEY (org_id, order_ref)
);

CREATE TABLE staging.order_lines_2nf (
  org_id TEXT NOT NULL,
  order_ref TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  product_sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(12, 2) NOT NULL CHECK (unit_price >= 0),
  line_total NUMERIC(12, 2) NOT NULL,
  PRIMARY KEY (org_id, order_ref, line_number),
  FOREIGN KEY (org_id, order_ref)
    REFERENCES staging.orders_2nf (org_id, order_ref)
    ON DELETE CASCADE
);

INSERT INTO staging.orders_2nf (
  org_id, order_ref, order_date, order_status,
  customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (org_id, order_ref)
  org_id,
  order_ref,
  order_date,
  order_status,
  customer_name,
  customer_email,
  customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_ref, line_number ASC;

INSERT INTO staging.order_lines_2nf (
  org_id, order_ref, line_number,
  product_sku, product_name, category_name,
  quantity, unit_price, line_total
)
SELECT
  org_id,
  order_ref,
  line_number,
  product_sku,
  product_name,
  category_name,
  quantity,
  unit_price,
  line_total
FROM staging.sales_1nf;
