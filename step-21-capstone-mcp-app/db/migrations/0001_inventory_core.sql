-- Migration 0001: Stockroom Inventory 3NF core schema
-- All business tables carry `org_id` for multi-tenant row-level security.

CREATE TABLE IF NOT EXISTS public.suppliers (
  id BIGSERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  contact_email TEXT NOT NULL,
  lead_time_days INTEGER NOT NULL DEFAULT 5 CHECK (lead_time_days > 0),
  payment_terms TEXT NOT NULL DEFAULT 'Net 30',
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);

CREATE INDEX IF NOT EXISTS suppliers_org_idx ON public.suppliers (org_id, name);

CREATE TABLE IF NOT EXISTS public.products (
  id BIGSERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
  reorder_point INTEGER NOT NULL DEFAULT 10 CHECK (reorder_point >= 0),
  reorder_quantity INTEGER NOT NULL DEFAULT 25 CHECK (reorder_quantity > 0),
  on_hand INTEGER NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  preferred_supplier_id BIGINT REFERENCES public.suppliers(id) ON DELETE SET NULL,
  archived BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, sku)
);

CREATE INDEX IF NOT EXISTS products_org_sku_idx ON public.products (org_id, sku);
CREATE INDEX IF NOT EXISTS products_org_low_stock_idx ON public.products (org_id, on_hand, reorder_point) WHERE archived = false;

CREATE TABLE IF NOT EXISTS public.stock_movements (
  id BIGSERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  product_id BIGINT NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  delta INTEGER NOT NULL CHECK (delta <> 0),
  reason TEXT NOT NULL CHECK (reason IN ('receive', 'sale', 'adjustment', 'return')),
  reference_note TEXT NOT NULL DEFAULT '',
  recorded_by_user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS stock_movements_org_product_idx
  ON public.stock_movements (org_id, product_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.purchase_orders (
  id BIGSERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  po_number TEXT NOT NULL,
  supplier_id BIGINT NOT NULL REFERENCES public.suppliers(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'approved', 'received', 'cancelled')),
  notes TEXT NOT NULL DEFAULT '',
  total_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  created_by_user_id TEXT NOT NULL,
  approved_by_user_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, po_number)
);

CREATE INDEX IF NOT EXISTS purchase_orders_org_status_idx
  ON public.purchase_orders (org_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.purchase_order_items (
  id BIGSERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  purchase_order_id BIGINT NOT NULL REFERENCES public.purchase_orders(id) ON DELETE CASCADE,
  product_id BIGINT NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
  UNIQUE (purchase_order_id, product_id)
);

CREATE INDEX IF NOT EXISTS purchase_order_items_org_po_idx
  ON public.purchase_order_items (org_id, purchase_order_id);

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id TEXT PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (char_length(currency) = 3),
  default_low_stock_threshold INTEGER NOT NULL DEFAULT 10 CHECK (default_low_stock_threshold >= 0),
  require_manager_approval_cents INTEGER NOT NULL DEFAULT 50000 CHECK (require_manager_approval_cents >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
