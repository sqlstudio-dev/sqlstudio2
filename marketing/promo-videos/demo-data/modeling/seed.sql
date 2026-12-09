INSERT INTO `customers` (id, customer_code, display_name) VALUES
  (1, 'C-1001', 'North Dock Lab'),
  (2, 'C-1002', 'Cedar Workshop');

INSERT INTO `addresses` (id, city, postal_code, country_code) VALUES
  (1, 'Gdynia', '81-001', 'PL'),
  (2, 'Lodz', '90-001', 'PL');

INSERT INTO `customer_addresses` (customer_id, address_id, address_role) VALUES
  (1, 1, 'delivery'),
  (2, 2, 'delivery');

INSERT INTO `categories` (id, name) VALUES
  (1, 'Field equipment'),
  (2, 'Warehouse supplies');

INSERT INTO `products` (id, sku, name, unit_price) VALUES
  (1, 'KIT-12', 'Field sensor kit', 85),
  (2, 'BIN-04', 'Stacking bin', 12.5),
  (3, 'LBL-08', 'Label roll', 6.25);

INSERT INTO `product_categories` (product_id, category_id) VALUES
  (1, 1),
  (2, 2),
  (3, 2),
  (1, 2);

INSERT INTO `suppliers` (id, supplier_code, name) VALUES
  (1, 'S-104', 'Baltic Supply Lab'),
  (2, 'S-208', 'Harbor Toolworks');

INSERT INTO `product_suppliers` (product_id, supplier_id, lead_days) VALUES
  (1, 1, 7),
  (1, 2, 4),
  (2, 2, 3),
  (3, 1, 2);

INSERT INTO `orders` (id, order_code, customer_id, ship_address_id, ordered_at) VALUES
  (1, 'SO-1040', 1, 1, '2026-03-01 09:00:00'),
  (2, 'SO-1041', 2, 2, '2026-03-02 10:00:00'),
  (3, 'SO-1042', 1, NULL, '2026-03-03 11:00:00');

INSERT INTO `order_items` (id, order_id, product_id, quantity, unit_price) VALUES
  (1, 1, 1, 2, 85),
  (2, 1, 2, 4, 12.5),
  (3, 2, 3, 8, 6.25),
  (4, 3, 2, 2, 12.5);

INSERT INTO `payments` (id, order_id, amount, paid_at) VALUES
  (1, 1, 220, '2026-03-01 09:05:00'),
  (2, 2, 50, '2026-03-02 10:05:00');

INSERT INTO `invoices` (id, order_id, invoice_code, issued_at) VALUES
  (1, 1, 'INV-310', '2026-03-01 12:00:00'),
  (2, 2, 'INV-311', '2026-03-02 12:00:00');

INSERT INTO `invoice_items` (invoice_id, order_item_id, line_amount) VALUES
  (1, 1, 170),
  (1, 2, 50),
  (2, 3, 50);

INSERT INTO `warehouses` (id, warehouse_code, city) VALUES
  (1, 'WH-N', 'Gdynia'),
  (2, 'WH-C', 'Lodz');

INSERT INTO `inventory` (product_id, warehouse_id, on_hand) VALUES
  (1, 1, 18),
  (1, 2, 12),
  (2, 1, 36),
  (3, 2, 72);

INSERT INTO `stock_movements` (id, product_id, warehouse_id, quantity_delta, moved_at) VALUES
  (1, 1, 1, 20, '2026-02-28 07:00:00'),
  (2, 1, 1, -2, '2026-03-01 12:30:00'),
  (3, 1, 2, 12, '2026-02-28 07:00:00'),
  (4, 2, 1, 40, '2026-02-28 07:00:00'),
  (5, 2, 1, -4, '2026-03-01 12:30:00'),
  (6, 3, 2, 80, '2026-02-28 07:00:00'),
  (7, 3, 2, -8, '2026-03-02 13:15:00');

INSERT INTO `shipments` (id, order_id, warehouse_id, tracking_code, shipped_at) VALUES
  (1, 1, 1, 'TRK-DEMO-1', '2026-03-01 12:30:00'),
  (2, 2, 2, 'TRK-DEMO-2', '2026-03-02 13:15:00');

INSERT INTO `shipment_items` (shipment_id, order_item_id, quantity) VALUES
  (1, 1, 2),
  (1, 2, 4),
  (2, 3, 8);

INSERT INTO `returns` (id, order_id, shipment_id, requested_at) VALUES
  (1, 1, 1, '2026-03-05 13:00:00');

INSERT INTO `return_items` (return_id, order_item_id, quantity, reason) VALUES
  (1, 2, 1, 'Damaged in transit');
