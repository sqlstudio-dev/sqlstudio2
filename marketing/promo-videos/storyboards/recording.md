# Capture sheet

Use Screen Studio on macOS, OBS on Windows/Linux, or browser capture for repeatable actions. Target 2560×1440 or 3840×2160, at 30 or 60 fps. This session captured 2560×1440 stills and 1600×900 motion. Disable notifications, isolate the profile library and use synthetic credentials away from the captured region. Keep handles around actions for editing.

| Scene | State and action | Seconds | Framing |
|---|---|---:|---|
| Startup and connections | Empty profile library seeded with disposable Commerce source and Fulfillment target. Open workspace and select source. | 5 | Hold on connection tiles |
| Editor and history | Run warehouses query, then join products with inventory. Leave earlier query visible. | 10 | Pan from prompt to preceding block |
| Inline results | Execute and inspect ordered stock totals | 8 | Hold on SKU and units |
| Chart and statistics | Plot ordered_at against order_value, enter fullscreen, then select Statistics | 10 + 5 | Keep axes and summary cards visible |
| Polling and export | Start read-only updates, pause and stop. Export PNG in fullscreen. | 10 + 5 | Keep refresh and export controls visible |
| Modeling | Fit commerce.sqlmodel, locate orders and its relationships, edit dispatch_priority in the designer, apply, fit again | 12 | 3/4/3/2 second sequence |
| Modeling detail | Locate shipments and inventory, inspect relationships, open Forward Engineer and review MySQL DDL | 12 | Frame keys, then schema script |
| Migration setup | Use two disposable profiles, select schema-and-data, map commerce_demo to commerce_copy | 8 | Hold setup and mapping |
| Migration copy | Review plan and SQL, approve fresh target, create schema, analyze tables, approve copy, execute and verify row counts | 18 | Follow copy button into the verification table |

Preserve raw takes. Add approved screenshots to screenshots/processed and H.264 footage to recordings/processed using shot IDs in src/utils/directions.ts. A still may carry a reading hold after a real action clip. Validate a final cut before delivery.
