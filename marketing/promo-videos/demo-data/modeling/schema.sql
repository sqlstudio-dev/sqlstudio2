-- Customers
CREATE TABLE `customers` (
  id INT NOT NULL,
  customer_code VARCHAR(16) NOT NULL UNIQUE,
  display_name VARCHAR(80) NOT NULL,
  PRIMARY KEY (id)
);

-- Customers
CREATE TABLE `addresses` (
  id INT NOT NULL,
  city VARCHAR(60) NOT NULL,
  postal_code VARCHAR(12) NOT NULL,
  country_code CHAR(2) NOT NULL,
  PRIMARY KEY (id)
);

-- Customers
CREATE TABLE `customer_addresses` (
  customer_id INT NOT NULL,
  address_id INT NOT NULL,
  address_role VARCHAR(16) NOT NULL,
  PRIMARY KEY (customer_id, address_id),
  CONSTRAINT fk_customer_addresses_customer_id FOREIGN KEY (customer_id) REFERENCES `customers` (id),
  CONSTRAINT fk_customer_addresses_address_id FOREIGN KEY (address_id) REFERENCES `addresses` (id)
);

-- Catalog
CREATE TABLE `categories` (
  id INT NOT NULL,
  name VARCHAR(48) NOT NULL UNIQUE,
  PRIMARY KEY (id)
);

-- Catalog
CREATE TABLE `products` (
  id INT NOT NULL,
  sku VARCHAR(24) NOT NULL UNIQUE,
  name VARCHAR(80) NOT NULL,
  unit_price DECIMAL(10,2) NOT NULL,
  PRIMARY KEY (id)
);

-- Catalog
CREATE TABLE `product_categories` (
  product_id INT NOT NULL,
  category_id INT NOT NULL,
  PRIMARY KEY (product_id, category_id),
  CONSTRAINT fk_product_categories_product_id FOREIGN KEY (product_id) REFERENCES `products` (id),
  CONSTRAINT fk_product_categories_category_id FOREIGN KEY (category_id) REFERENCES `categories` (id)
);

-- Catalog
CREATE TABLE `suppliers` (
  id INT NOT NULL,
  supplier_code VARCHAR(24) NOT NULL UNIQUE,
  name VARCHAR(80) NOT NULL,
  PRIMARY KEY (id)
);

-- Catalog
CREATE TABLE `product_suppliers` (
  product_id INT NOT NULL,
  supplier_id INT NOT NULL,
  lead_days INT NOT NULL,
  PRIMARY KEY (product_id, supplier_id),
  CONSTRAINT fk_product_suppliers_product_id FOREIGN KEY (product_id) REFERENCES `products` (id),
  CONSTRAINT fk_product_suppliers_supplier_id FOREIGN KEY (supplier_id) REFERENCES `suppliers` (id)
);

-- Sales
CREATE TABLE `orders` (
  id INT NOT NULL,
  order_code VARCHAR(24) NOT NULL UNIQUE,
  customer_id INT NOT NULL,
  ship_address_id INT,
  ordered_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT fk_orders_customer_id FOREIGN KEY (customer_id) REFERENCES `customers` (id),
  CONSTRAINT fk_orders_ship_address_id FOREIGN KEY (ship_address_id) REFERENCES `addresses` (id)
);

CREATE INDEX idx_orders_ordered_at ON `orders` (ordered_at);

-- Sales
CREATE TABLE `order_items` (
  id INT NOT NULL,
  order_id INT NOT NULL,
  product_id INT NOT NULL,
  quantity INT NOT NULL,
  unit_price DECIMAL(10,2) NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT fk_order_items_order_id FOREIGN KEY (order_id) REFERENCES `orders` (id),
  CONSTRAINT fk_order_items_product_id FOREIGN KEY (product_id) REFERENCES `products` (id)
);

CREATE INDEX idx_order_items_order_id ON `order_items` (order_id, product_id);

-- Sales
CREATE TABLE `payments` (
  id INT NOT NULL,
  order_id INT NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  paid_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT fk_payments_order_id FOREIGN KEY (order_id) REFERENCES `orders` (id)
);

-- Sales
CREATE TABLE `invoices` (
  id INT NOT NULL,
  order_id INT NOT NULL,
  invoice_code VARCHAR(24) NOT NULL UNIQUE,
  issued_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT fk_invoices_order_id FOREIGN KEY (order_id) REFERENCES `orders` (id)
);

-- Sales
CREATE TABLE `invoice_items` (
  invoice_id INT NOT NULL,
  order_item_id INT NOT NULL,
  line_amount DECIMAL(12,2) NOT NULL,
  PRIMARY KEY (invoice_id, order_item_id),
  CONSTRAINT fk_invoice_items_invoice_id FOREIGN KEY (invoice_id) REFERENCES `invoices` (id),
  CONSTRAINT fk_invoice_items_order_item_id FOREIGN KEY (order_item_id) REFERENCES `order_items` (id)
);

-- Inventory
CREATE TABLE `warehouses` (
  id INT NOT NULL,
  warehouse_code VARCHAR(16) NOT NULL UNIQUE,
  city VARCHAR(60) NOT NULL,
  PRIMARY KEY (id)
);

-- Inventory
CREATE TABLE `inventory` (
  product_id INT NOT NULL,
  warehouse_id INT NOT NULL,
  on_hand INT NOT NULL,
  PRIMARY KEY (product_id, warehouse_id),
  CONSTRAINT fk_inventory_product_id FOREIGN KEY (product_id) REFERENCES `products` (id),
  CONSTRAINT fk_inventory_warehouse_id FOREIGN KEY (warehouse_id) REFERENCES `warehouses` (id)
);

-- Inventory
CREATE TABLE `stock_movements` (
  id INT NOT NULL,
  product_id INT NOT NULL,
  warehouse_id INT NOT NULL,
  quantity_delta INT NOT NULL,
  moved_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT fk_stock_movements_product_id FOREIGN KEY (product_id) REFERENCES `products` (id),
  CONSTRAINT fk_stock_movements_warehouse_id FOREIGN KEY (warehouse_id) REFERENCES `warehouses` (id)
);

CREATE INDEX idx_stock_movements_moved_at ON `stock_movements` (moved_at);

-- Fulfillment
CREATE TABLE `shipments` (
  id INT NOT NULL,
  order_id INT NOT NULL,
  warehouse_id INT NOT NULL,
  tracking_code VARCHAR(32) NOT NULL UNIQUE,
  shipped_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT fk_shipments_order_id FOREIGN KEY (order_id) REFERENCES `orders` (id),
  CONSTRAINT fk_shipments_warehouse_id FOREIGN KEY (warehouse_id) REFERENCES `warehouses` (id)
);

-- Fulfillment
CREATE TABLE `shipment_items` (
  shipment_id INT NOT NULL,
  order_item_id INT NOT NULL,
  quantity INT NOT NULL,
  PRIMARY KEY (shipment_id, order_item_id),
  CONSTRAINT fk_shipment_items_shipment_id FOREIGN KEY (shipment_id) REFERENCES `shipments` (id),
  CONSTRAINT fk_shipment_items_order_item_id FOREIGN KEY (order_item_id) REFERENCES `order_items` (id)
);

-- Fulfillment
CREATE TABLE `returns` (
  id INT NOT NULL,
  order_id INT NOT NULL,
  shipment_id INT,
  requested_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT fk_returns_order_id FOREIGN KEY (order_id) REFERENCES `orders` (id),
  CONSTRAINT fk_returns_shipment_id FOREIGN KEY (shipment_id) REFERENCES `shipments` (id)
);

-- Fulfillment
CREATE TABLE `return_items` (
  return_id INT NOT NULL,
  order_item_id INT NOT NULL,
  quantity INT NOT NULL,
  reason VARCHAR(64) NOT NULL,
  PRIMARY KEY (return_id, order_item_id),
  CONSTRAINT fk_return_items_return_id FOREIGN KEY (return_id) REFERENCES `returns` (id),
  CONSTRAINT fk_return_items_order_item_id FOREIGN KEY (order_item_id) REFERENCES `order_items` (id)
);
