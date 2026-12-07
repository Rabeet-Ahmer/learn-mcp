-- Migration 0004: Third Normal Form (3NF) in public schema.
-- Rule: No non-key column depends on another non-key column.
--   - customer_name, customer_city depend on customer_email -> public.customers
--   - category_name belongs in public.categories
--   - product_name, category_id, catalog_price depend on product_sku -> public.products
--   - order_items keeps unit_price as an intentional copy at sale time so historical
--     invoices do not change when catalog_price changes.
-- Every table includes org_id in its primary key and composite foreign keys so no row
-- can reference another company's record.

CREATE TABLE public.customers (
  org_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  city TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE public.categories (
  org_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE public.products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  catalog_price NUMERIC(12, 2) NOT NULL CHECK (catalog_price >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id)
    REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE public.orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_ref TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'shipped', 'delivered', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_ref),
  FOREIGN KEY (org_id, customer_id)
    REFERENCES public.customers (org_id, customer_id)
);

CREATE TABLE public.order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(12, 2) NOT NULL CHECK (unit_price >= 0),
  line_total NUMERIC(12, 2) GENERATED ALWAYS AS (quantity * unit_price) STORED,
  PRIMARY KEY (org_id, order_id, line_number),
  FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders (org_id, order_id)
    ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
);

-- 1. Categories
INSERT INTO public.categories (org_id, category_id, name)
SELECT DISTINCT
  org_id,
  'cat_' || regexp_replace(lower(category_name), '[^a-z0-9]+', '_', 'g') AS category_id,
  category_name
FROM staging.order_lines_2nf;

-- 2. Products (latest price per SKU becomes current catalog_price)
INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price)
SELECT DISTINCT ON (l.org_id, l.product_sku)
  l.org_id,
  'prod_' || regexp_replace(lower(l.product_sku), '[^a-z0-9]+', '_', 'g') AS product_id,
  'cat_' || regexp_replace(lower(l.category_name), '[^a-z0-9]+', '_', 'g') AS category_id,
  l.product_sku,
  l.product_name,
  l.unit_price AS catalog_price
FROM staging.order_lines_2nf AS l
JOIN staging.orders_2nf AS o
  ON o.org_id = l.org_id AND o.order_ref = l.order_ref
ORDER BY l.org_id, l.product_sku, o.order_date DESC, l.order_ref DESC;

-- 3. Customers (latest order's city resolves the flat-table city discrepancy cleanly)
INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_email)
  org_id,
  'cust_' || substr(md5(lower(customer_email)), 1, 12) AS customer_id,
  customer_name,
  lower(customer_email) AS email,
  customer_city
FROM staging.orders_2nf
ORDER BY org_id, customer_email, order_date DESC, order_ref DESC;

-- 4. Orders
INSERT INTO public.orders (org_id, order_id, customer_id, order_ref, order_date, status)
SELECT
  o.org_id,
  'ord_' || regexp_replace(lower(o.order_ref), '[^a-z0-9]+', '_', 'g') AS order_id,
  c.customer_id,
  o.order_ref,
  o.order_date,
  o.order_status
FROM staging.orders_2nf AS o
JOIN public.customers AS c
  ON c.org_id = o.org_id AND c.email = lower(o.customer_email);

-- 5. Order items (keeps unit_price from the moment of sale)
INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
SELECT
  l.org_id,
  ord.order_id,
  l.line_number,
  p.product_id,
  l.quantity,
  l.unit_price
FROM staging.order_lines_2nf AS l
JOIN public.orders AS ord
  ON ord.org_id = l.org_id AND ord.order_ref = l.order_ref
JOIN public.products AS p
  ON p.org_id = l.org_id AND p.sku = l.product_sku;
