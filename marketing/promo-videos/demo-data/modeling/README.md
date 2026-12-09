# Commerce and logistics

Open commerce.sqlmodel with the Database Modeling import command. Use Fit diagram for the whole model. Locate orders to inspect links to customers, order_items and payments. Edit the offline copy to add dispatch_priority. Open Forward Engineer to inspect SQL. The model targets MySQL 8.4.

Create a new, empty disposable MySQL 8.4 database named commerce_demo. In the MySQL client, select it and run these commands from this directory.

```sql
USE commerce_demo;
SOURCE schema.sql;
SOURCE seed.sql;
SELECT p.sku, SUM(i.on_hand) AS units_available
FROM products AS p JOIN inventory AS i ON i.product_id = p.id
GROUP BY p.id, p.sku ORDER BY units_available DESC;
```

All 20 tables contain synthetic rows. The schema contains 26 foreign keys across customers, catalog, sales, inventory and fulfillment. For migration, create an isolated target profile with permission to create commerce_copy, select schema-and-data and map commerce_demo to commerce_copy. Review SQL, create objects, analyze the transfer and verify row counts. The recorded MySQL 8.4.1 rehearsal copied all 55 rows and applied the deferred keys.
