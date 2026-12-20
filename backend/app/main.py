# Copyright (c) 2026 dev4fun. All rights reserved.
#
# This program is free software; you can redistribute it and/or modify
# it under the terms of the GNU General Public License, version 2.0,
# as published by the Free Software Foundation.
#
# This program is designed to work with certain software (including
# but not limited to OpenSSL) that is licensed under separate terms, as
# designated in a particular file or component or in included license
# documentation.  The authors of MySQL hereby grant you an additional
# permission to link the program and your derivative works with the
# separately licensed software that they have either included with
# the program or referenced in the documentation.
# This program is distributed in the hope that it will be useful,  but
# WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
# the GNU General Public License, version 2.0, for more details.
#
# You should have received a copy of the GNU General Public License
# along with this program; if not, write to the Free Software Foundation, Inc.,
# 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA

import logging
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.concurrency import contextmanager_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from app.api.connections import create_connections_router
from app.api.migrations import create_migrations_router
from app.api.models import create_models_router
from app.api.sql import create_sql_router
from app.database.config import DatabaseConnectionConfig
from app.database.connection_import import discover_connections_xml, parse_connections_xml
from app.database.connection_store import ConnectionStore, default_connections_file
from app.database.session_manager import SessionManager
from app.desktop_credential import (credential_file, declare_credential_header, exclude_identity_query,
                                    require_credential, standalone_credential)
from app.migration.execution import ExecutionStore
from app.migration.jobs import JobRunner
from app.migration.projects import ProjectStore, default_projects_dir
from app.modeling.model_library import ModelLibrary, default_models_dir, default_state_file
from app.plugins.loader import load_plugins
from app.request_guard import install_request_guard
from app.user_data import (LEGACY_ITEMS, MIGRATION_MARKER, PREVIOUS_FOLDER_MARKER, claim_data_dir, legacy_data_dir,
                           migrate_legacy_state, previous_user_data_dir, user_data_dir)

log = logging.getLogger("endless.startup")


def migrate_earlier_state() -> None:
    """Copies state earlier versions kept elsewhere into the per-user folder, except items moved by an override: first
    from the per-user folder of earlier builds (EndlessControl) unless ENDLESS_DATA_DIR names the folder, then from
    backend/. Neither replaces a file the per-user folder already has."""
    overrides = {"connection.json": "ENDLESS_CONNECTIONS_FILE", "modeling.json": "ENDLESS_MODELING_FILE",
                 "model-recovery": "ENDLESS_MODELING_FILE", "migration-projects": "ENDLESS_MIGRATIONS_DIR"}
    names = [name for name in LEGACY_ITEMS if not os.getenv(overrides[name])]
    destination = user_data_dir()
    reports = []
    if not os.getenv("ENDLESS_DATA_DIR"):
        # The earlier folder's own marker comes along, so state it already took from backend/ is not copied again.
        reports.append(migrate_legacy_state(previous_user_data_dir(), destination, [*names, MIGRATION_MARKER], PREVIOUS_FOLDER_MARKER))
    reports.append(migrate_legacy_state(legacy_data_dir(), destination, names))
    failed = sum(len(report.failed) for report in reports)
    if failed:
        log.error("Could not copy %d file(s) of earlier state into %s; retrying on the next start", failed, destination)


credential = standalone_credential()
# Before anything reads or writes per-user state: a second backend would mark this one's running migration executions
# as interrupted (ExecutionStore.recover) and overwrite its saved files. Raises DataDirInUse.
data_dir_lock = claim_data_dir(user_data_dir())
migrate_earlier_state()
config =DatabaseConnectionConfig.from_environment()
plugins = load_plugins()
store = ConnectionStore(default_connections_file())


def initialize_connections(store: ConnectionStore, config: DatabaseConnectionConfig) -> None:
    """Create connection.json on first start from SqlStudio's connections.xml or the environment defaults."""
    if store.exists():
        store.load()
        return
    xml_path = discover_connections_xml()
    if xml_path is not None:
        try:
            profiles, skipped = parse_connections_xml(xml_path.read_text(encoding="utf-8"))
            store.add_many(profiles)
            log.info("Imported %d connections from %s (%d skipped)", len(profiles), xml_path, skipped)
        except Exception as error:
            log.warning("Could not import %s: %s", xml_path, error)
    if not store.list():
        store.add(config.seed_profile())
    store.save()


initialize_connections(store, config)
session_manager = SessionManager(store, plugins, config.result_limit, config.time_series_limit)
migration_jobs = JobRunner()
restore_jobs = JobRunner()


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    access_log = logging.getLogger("uvicorn.access")
    access_log.addFilter(exclude_identity_query)
    try:
        async with contextmanager_in_threadpool(credential_file(data_dir_lock.path.parent, credential)):
            yield
    finally:
        access_log.removeFilter(exclude_identity_query)
        migration_jobs.shutdown()
        restore_jobs.shutdown()
        session_manager.close_all()


app = FastAPI(title="SQLStudio2 SQL API", version="2.0.0", lifespan=lifespan)
install_request_guard(app)
if credential is not None:
    require_credential(app, credential)
declare_credential_header(app)
app.include_router(create_connections_router(store, plugins))
app.include_router(create_sql_router(session_manager, restore_jobs))
app.include_router(create_models_router(ModelLibrary(default_state_file(), default_models_dir()), plugins))
migration_projects = ProjectStore(default_projects_dir())
migration_executions = ExecutionStore(migration_projects.directory / "executions")
# Executions that were running when the backend stopped are marked interrupted; they are reconciled, never resumed.
for interrupted in migration_executions.recover():
    log.warning("Migration execution %s was interrupted by a restart", interrupted)
app.include_router(create_migrations_router(migration_projects, session_manager, migration_jobs, plugins, migration_executions))


@app.exception_handler(RequestValidationError)
async def request_validation_error(_: Request, exc: RequestValidationError) -> JSONResponse:
    # A missing field can put the entire request body, including passwords, in input.
    detail = [{key: error[key] for key in ("loc", "msg", "type")} for error in exc.errors()]
    return JSONResponse(status_code=422, content={"detail": detail})


@app.get("/api/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}
