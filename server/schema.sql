-- Plywood ERP Database Schema

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('Admin', 'Staff')),
  email TEXT UNIQUE NOT NULL,
  password TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  size TEXT,
  barcode TEXT,
  status TEXT DEFAULT 'Active'
);

CREATE TABLE IF NOT EXISTS batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID REFERENCES products(id),
  product_code TEXT,
  product_name TEXT NOT NULL,
  category TEXT NOT NULL,
  batch_number TEXT NOT NULL,
  supplier TEXT,
  quantity INTEGER DEFAULT 0,
  rate NUMERIC DEFAULT 0,
  date DATE DEFAULT CURRENT_DATE,
  available_qty INTEGER DEFAULT 0,
  damage_qty INTEGER DEFAULT 0,
  display_qty INTEGER DEFAULT 0,
  hold_qty INTEGER DEFAULT 0,
  stock_maintain INTEGER DEFAULT 0,
  is_nil BOOLEAN DEFAULT FALSE,
  is_cancelled BOOLEAN DEFAULT FALSE,
  is_dead_stock BOOLEAN DEFAULT FALSE,
  description TEXT,
  status TEXT DEFAULT 'Active'
);

CREATE TABLE IF NOT EXISTS purchases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID REFERENCES products(id),
  batch_id UUID REFERENCES batches(id),
  supplier_name TEXT NOT NULL,
  supplier_phone TEXT,
  product_name TEXT NOT NULL,
  category TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  rate NUMERIC NOT NULL,
  total_amount NUMERIC NOT NULL,
  batch_number TEXT NOT NULL,
  date DATE DEFAULT CURRENT_DATE
);

CREATE TABLE IF NOT EXISTS sales (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID REFERENCES products(id),
  batch_id UUID REFERENCES batches(id),
  order_no TEXT,
  customer TEXT NOT NULL,
  client_phone TEXT,
  product TEXT NOT NULL,
    category TEXT NOT NULL,
    ordered_qty INTEGER NOT NULL,
    delivered_qty INTEGER DEFAULT 0,
    pending_qty INTEGER DEFAULT 0,
    cancelled_qty INTEGER NOT NULL DEFAULT 0,
    rate NUMERIC,
    "GST" NUMERIC DEFAULT 0,
    total_price NUMERIC,
    order_date DATE DEFAULT CURRENT_DATE,
    value_category TEXT,
    batch_no TEXT,
    stock_category TEXT DEFAULT 'Available',
    remarks TEXT,
    status TEXT DEFAULT 'Pending' CHECK (status IN ('Pending', 'Confirmed', 'Partial', 'Delivered', 'Cancelled')),
    damage_qty INTEGER DEFAULT 0,
    delivered_at TIMESTAMP,
    estimated_delivery_date DATE,
    is_order BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS challans (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    product_id UUID REFERENCES products(id),
    batch_id UUID REFERENCES batches(id),
    challan_no TEXT NOT NULL,
    sales_id UUID REFERENCES sales(id),
    customer TEXT NOT NULL,
    client_phone TEXT,
    product TEXT NOT NULL,
    batch_no TEXT,
    quantity INTEGER NOT NULL,
    created_at DATE DEFAULT CURRENT_DATE,
    notes TEXT,
    is_printed BOOLEAN DEFAULT FALSE,
    stock_category TEXT DEFAULT 'Available',
    is_cancelled BOOLEAN DEFAULT FALSE,
    cancelled_at TIMESTAMP,
    is_built BOOLEAN DEFAULT FALSE,
    bill_no TEXT,
    restored_qty INTEGER,
    is_challan_generated BOOLEAN DEFAULT FALSE,
    is_order BOOLEAN DEFAULT FALSE,
    status TEXT DEFAULT 'Delivered',
    delivered_at TIMESTAMP,
    delivery_date DATE,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS sales_returns (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    product_id UUID REFERENCES products(id),
    batch_id UUID REFERENCES batches(id),
    sales_id UUID REFERENCES sales(id) ON DELETE SET NULL,
    challan_id UUID REFERENCES challans(id) ON DELETE SET NULL,
    challan_no TEXT,
    return_type TEXT NOT NULL DEFAULT 'independent' CHECK (return_type IN ('sales_linked', 'independent', 'legacy_unallocated')),
    status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Cancelled')),
    cancelled_at TIMESTAMPTZ,
    cancelled_by TEXT,
    cancel_notes TEXT,
    idempotency_key TEXT UNIQUE,
    client_name TEXT NOT NULL,
    client_phone TEXT,
    price_category TEXT,
    receive_date DATE DEFAULT CURRENT_DATE,
    product_name TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    batch_no TEXT,
    notes TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS sales_return_allocations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sales_return_id UUID NOT NULL REFERENCES sales_returns(id) ON DELETE CASCADE,
    sales_id UUID NOT NULL REFERENCES sales(id),
    challan_id UUID NOT NULL REFERENCES challans(id),
    challan_no TEXT NOT NULL,
    product_id UUID REFERENCES products(id),
    batch_id UUID REFERENCES batches(id),
    allocated_qty INTEGER NOT NULL CHECK (allocated_qty > 0),
    idempotency_key TEXT UNIQUE,
    notes TEXT,
    allocated_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  
  CREATE TABLE IF NOT EXISTS clients (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT UNIQUE NOT NULL,
    name_gujarati TEXT,
    phone TEXT,
    price_category TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS holds (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    product_id UUID REFERENCES products(id),
    batch_id UUID REFERENCES batches(id),
    client_name TEXT NOT NULL,
    client_phone TEXT,
    product_name TEXT NOT NULL, 
    category TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    held_qty INTEGER,
    batch_no TEXT,
    hold_date DATE DEFAULT CURRENT_DATE,
    status TEXT DEFAULT 'Active'
  );

  CREATE TABLE IF NOT EXISTS challan_notes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  note TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Completed')),
  created_by TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS batch_rename_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID NOT NULL REFERENCES batches(id),
  product_id UUID REFERENCES products(id),
  old_batch_number TEXT NOT NULL,
  new_batch_number TEXT NOT NULL,
  changed_by TEXT,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  is_consumed BOOLEAN NOT NULL DEFAULT FALSE,
  consumed_at TIMESTAMPTZ,
  consumed_sale_id UUID REFERENCES sales(id)
);

CREATE TABLE IF NOT EXISTS stock_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  movement_type TEXT NOT NULL CHECK (movement_type IN ('IN', 'OUT')),
  source_type TEXT NOT NULL,
  source_id TEXT,
  idempotency_key TEXT UNIQUE,
  product_id UUID REFERENCES products(id),
  batch_id UUID NOT NULL REFERENCES batches(id),
  stock_category TEXT NOT NULL DEFAULT 'Available' CHECK (stock_category IN ('Available', 'Display', 'Damage', 'Hold')),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  balance_before INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  effective_date DATE NOT NULL DEFAULT CURRENT_DATE,
  notes TEXT,
  actor_id TEXT,
  actor_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT,
  username TEXT,
  user_role TEXT,
  module TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  entity_name TEXT,
  summary TEXT,
  old_data JSONB,
  new_data JSONB,
  ip_address TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Seed initial admin user
INSERT INTO users (name, role, email, password) 
VALUES ('Admin', 'Admin', 'admin@erp.com', 'admin123')
ON CONFLICT (email) DO NOTHING;

-- Indexes for performance
CREATE INDEX IF NOT EXISTS idx_sales_order_no ON sales(order_no);
CREATE INDEX IF NOT EXISTS idx_sales_customer ON sales(customer);
CREATE INDEX IF NOT EXISTS idx_sales_estimated_delivery ON sales(estimated_delivery_date);
CREATE INDEX IF NOT EXISTS idx_sales_order_date ON sales(order_date);
CREATE INDEX IF NOT EXISTS idx_sales_status ON sales(status);
CREATE INDEX IF NOT EXISTS idx_challans_sales_id ON challans(sales_id);
CREATE INDEX IF NOT EXISTS idx_challans_customer ON challans(customer);
CREATE INDEX IF NOT EXISTS idx_challans_product ON challans(product);
CREATE INDEX IF NOT EXISTS idx_challans_cancelled ON challans(is_cancelled);
CREATE INDEX IF NOT EXISTS idx_challans_challan_no ON challans(challan_no);
CREATE INDEX IF NOT EXISTS idx_challans_created_at ON challans(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_batches_product_name ON batches(product_name);
CREATE INDEX IF NOT EXISTS idx_batches_category_lower ON batches(LOWER(category));
CREATE INDEX IF NOT EXISTS idx_batches_date_desc ON batches(date DESC);
CREATE INDEX IF NOT EXISTS idx_batches_prod_batch ON batches(LOWER(product_name), LOWER(batch_number));
CREATE INDEX IF NOT EXISTS idx_products_name_lower ON products(LOWER(TRIM(name)));
CREATE INDEX IF NOT EXISTS idx_sales_returns_product_name ON sales_returns(LOWER(TRIM(product_name)));
CREATE INDEX IF NOT EXISTS idx_sales_returns_client_name ON sales_returns(LOWER(TRIM(client_name)));
CREATE INDEX IF NOT EXISTS idx_clients_name_lower ON clients(LOWER(TRIM(name)));
CREATE INDEX IF NOT EXISTS idx_clients_phone ON clients(TRIM(phone)) WHERE phone IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_holds_client_name ON holds(LOWER(TRIM(client_name)));
CREATE INDEX IF NOT EXISTS idx_holds_status ON holds(status);
CREATE INDEX IF NOT EXISTS idx_purchases_prod_batch ON purchases(LOWER(TRIM(product_name)), LOWER(TRIM(batch_number)));
CREATE INDEX IF NOT EXISTS idx_purchases_date ON purchases(date DESC);
CREATE INDEX IF NOT EXISTS idx_challans_status_active ON challans(status, is_cancelled) WHERE is_cancelled = FALSE;
CREATE INDEX IF NOT EXISTS idx_challans_delivery_date ON challans(delivery_date DESC) WHERE status = 'Delivered';
CREATE INDEX IF NOT EXISTS idx_sales_pending_status ON sales(status, pending_qty) WHERE status != 'Cancelled';
CREATE INDEX IF NOT EXISTS idx_challan_notes_status ON challan_notes(status);
CREATE INDEX IF NOT EXISTS idx_challan_notes_created_at ON challan_notes(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_batches_product_id ON batches(product_id);
CREATE INDEX IF NOT EXISTS idx_batches_prod_id_norm_batch ON batches(product_id, LOWER(TRIM(COALESCE(NULLIF(batch_number, ''), '0'))));
CREATE INDEX IF NOT EXISTS idx_purchases_batch_id ON purchases(batch_id);
CREATE INDEX IF NOT EXISTS idx_purchases_product_id ON purchases(product_id);
CREATE INDEX IF NOT EXISTS idx_sales_batch_id ON sales(batch_id);
CREATE INDEX IF NOT EXISTS idx_sales_product_id ON sales(product_id);
CREATE INDEX IF NOT EXISTS idx_sales_returns_batch_id ON sales_returns(batch_id);
CREATE INDEX IF NOT EXISTS idx_sales_returns_product_id ON sales_returns(product_id);
CREATE INDEX IF NOT EXISTS idx_sales_returns_sales_id ON sales_returns(sales_id);
CREATE INDEX IF NOT EXISTS idx_sales_returns_challan_id ON sales_returns(challan_id);
CREATE INDEX IF NOT EXISTS idx_sales_returns_return_type ON sales_returns(return_type);
CREATE INDEX IF NOT EXISTS idx_sales_returns_active ON sales_returns(return_type, challan_id, batch_id) WHERE status = 'Active';
CREATE INDEX IF NOT EXISTS idx_sales_return_allocations_return_id ON sales_return_allocations(sales_return_id);
CREATE INDEX IF NOT EXISTS idx_sales_return_allocations_challan_id ON sales_return_allocations(challan_id);
CREATE INDEX IF NOT EXISTS idx_sales_return_allocations_sales_id ON sales_return_allocations(sales_id);
CREATE INDEX IF NOT EXISTS idx_challans_batch_id ON challans(batch_id);
CREATE INDEX IF NOT EXISTS idx_challans_product_id ON challans(product_id);
CREATE INDEX IF NOT EXISTS idx_holds_batch_id ON holds(batch_id);
CREATE INDEX IF NOT EXISTS idx_holds_product_id ON holds(product_id);
CREATE INDEX IF NOT EXISTS idx_batch_rename_history_batch_id ON batch_rename_history(batch_id);
CREATE INDEX IF NOT EXISTS idx_batch_rename_history_changed_at ON batch_rename_history(changed_at DESC);
CREATE INDEX IF NOT EXISTS idx_batch_rename_history_pending ON batch_rename_history(product_id) WHERE is_consumed = FALSE;
CREATE INDEX IF NOT EXISTS idx_stock_movements_batch_date ON stock_movements(batch_id, effective_date, created_at);
CREATE INDEX IF NOT EXISTS idx_stock_movements_product_date ON stock_movements(product_id, effective_date);
CREATE INDEX IF NOT EXISTS idx_stock_movements_source ON stock_movements(source_type, source_id);
CREATE INDEX IF NOT EXISTS idx_challans_unique_active_p ON challans(sales_id) WHERE challan_no LIKE 'P-%' AND status = 'Pending' AND is_cancelled = FALSE;
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_module_entity ON audit_logs (module, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_user ON audit_logs (user_id, created_at DESC);

