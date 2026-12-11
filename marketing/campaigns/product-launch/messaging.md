# Claims for this branch

| Pillar | Evidence | Approved scope |
|---|---|---|
| Modeling | Native commerce.sqlmodel, offline designer, captured relationship navigation, column edit, forward-engineering dialog | Design a 20-table MySQL schema, inspect links and generate DDL. Backend validated the model with zero issues. |
| Migrations | Captured wizard on MySQL 8.4.1, from commerce_demo to commerce_copy in a fresh local server | Moved 55 synthetic rows in 20 tables. All row counts passed. Deferred foreign keys succeeded. |
| Cross-engine | backend/app/migration/types.py, conversion.py, transfer.py and web/src/components/migration/OverviewStep.tsx | Branch code implements MySQL-family and SQL Server paths, including conversion warnings and manual review. The captured run used MySQL at both ends. |
| Editor | Live SQL execution on the commerce fixture | Continuous notebook and inline history. Chart, statistics, read-only polling and PNG export exercised with the MySQL profile. |
| Connectors | backend/plugins and feature-description.md | MySQL, MariaDB, PostgreSQL and QuestDB connectors exist. Capabilities and runtime evidence vary per connector. |
| AI | Assistant integrations described in ext/endless.editor/README.md | Scoped assistant integrations exist. Cross-team investigation of internal data is a roadmap concept. |

The migration wizard supports schema, data and combined workflows. The branch documents incomplete step 15 reporting and partial commits on cancellation. Omit transactional rollback, general schema diff, zero downtime and universal compatibility claims. Reverse engineering has implementation and prior documented coverage. The showcase demonstrates offline modeling and forward SQL. Release tags and other operating systems were outside this capture. [Issue 33](https://github.com/sqlstudio-dev/sqlstudio/issues/33) · [Project](https://github.com/sqlstudio-dev/sqlstudio).
