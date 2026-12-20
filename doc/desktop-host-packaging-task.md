# Ship SQLStudio as a self-starting desktop app on Windows, macOS, and Linux

## Goal

A user installs SQLStudio and opens it from the Start menu, Finder, or the Linux application launcher. The native host starts a private backend, loads the packaged React UI, and can execute a query. The user needs no system Python, Node.js, Vite, activated virtual environment, or manually started server.

Implement the feature and its tests across all three hosts. Use the existing C# / WebView2, Swift / WKWebView, and C / GTK / WebKitGTK implementations.

## 1. Package the application

- [ ] Extend the existing build entry point with a documented release-packaging command. Produce a Windows installable distribution, a macOS `.app`, and a Linux package for a documented distribution baseline. Build and test each artifact on its target platform.
- [ ] Include `web/dist`, a private redistributable CPython runtime, the FastAPI application, connector plugins, assistant helpers, and their runtime dependencies. Use a reproducible dependency set for each release target. Resolve installed resources independently of the current working directory.
- [ ] Preserve runtime discovery of `*_connector.py` files and dynamically imported drivers. Use the bundled interpreter for the assistant helper as well as the API. Document external prerequisites for connectors that require a vendor driver, JVM, or other separately installed component.
- [ ] Store writable connection, modeling, and migration state in per-user data directories. Provide a tested migration path for existing data that preserves both the original files and any newer destination data.

## 2. Make the native host own backend startup

- [ ] Read `backend.port` from the per-user `config.json` beside `workspace.json`, defaulting to `8000`. Reuse the shared configuration work if it has landed. Keep the same schema and file locations if this issue lands first.
- [ ] Launch the bundled backend on `127.0.0.1`. Have the child bind the configured port directly and retain the successful socket for Uvicorn. On an address-in-use error, try successive ports through `65535`. Surface other bind errors immediately.
- [ ] Have the child report its selected port over a private parent–child channel. Apply a bounded readiness timeout and verify the host is talking to its own child. An unrelated process responding successfully to `/api/health` must never be accepted as SQLStudio’s backend.
- [ ] After readiness succeeds, atomically persist the selected port and preserve unrelated configuration fields. Keep the running instance’s endpoint in memory. If saving fails, report the persistence error and keep the healthy session usable.
- [ ] Give the host ownership of child cleanup on normal exit, failed startup, and unexpected host termination. Surface startup errors in the native window, including failures that occur before React can load.
- [ ] Verify the existing migration-recovery behavior before allowing multiple backends to share a user data directory. Define and test a second-launch policy that protects active jobs and saved state. Reusing the running app is acceptable.

## 3. Connect the packaged React UI

- [ ] Load packaged assets from a stable UI origin or location on each platform. Preserve editor and workspace storage when the backend port changes.
- [ ] Supply the actual API URL to React before its first request. Route SQL, modeling, and migrations through one runtime API configuration. Preserve standalone browser development with `VITE_API_URL`.
- [ ] Protect the desktop API with a per-launch credential shared privately with the trusted UI. Keep it out of URLs, logs, and `config.json`. Verify the packaged WebView’s origin and API access on each OS, including that unrelated web content cannot invoke privileged API or bridge operations.
- [ ] Integrate with `build.ps1 -Start`, the development scripts, and VS Code debugging so each launch mode has one backend owner and all readiness checks target the correct port.

## 4. Automated regression tests

Use temporary user directories, controlled child processes, and deterministic fixtures. Exercise behavior through the normal entry points.

| Scenario | Expected result |
| --- | --- |
| First launch with no config | The host starts the backend on `8000` when available, loads the UI, and records the port. |
| `8000` and `8001` occupied | The backend binds `8002`. SQL, modeling, and migrations reach that instance. Both unrelated listeners remain usable. |
| A different service answers `/api/health` on `8000` | The host ignores it and connects only to its own child. |
| Restart after port fallback | The host reuses the saved port when available. Editor state remains visible even if a later launch selects another port. |
| Port `65535` occupied, child exits early, or readiness times out | Startup ends with an actionable error, preserves the previously saved port, and leaves no orphan process. |
| Config is read-only or contains unrelated fields | A write failure leaves the healthy app usable. A successful update preserves unrelated settings. |
| Normal close, forced host termination, and second launch | Child cleanup releases the port. A second launch cannot interrupt another instance’s active migration or overwrite its state. |
| Missing or incorrect desktop credential | Protected API calls fail. Valid requests from the packaged UI succeed. |
| Read-only install directory and paths containing spaces | Startup, connector discovery, assistant-helper launch, and writes to per-user data all work. |

## 5. Release acceptance

- [ ] Install the **built artifact** on a clean Windows, macOS, and Linux environment. Launch it through the normal OS launcher from outside the repository. Record the OS, architecture, artifact, and result.
- [ ] On each platform, occupy the default port, open SQLStudio, and run a real query through the packaged React UI using a deterministic local fixture such as DuckDB. Verify the returned value and the port saved to `config.json`.
- [ ] Exercise packaged driver loading for every connector advertised as bundled. Report missing external prerequisites by connector. Keep live database tests explicitly opt-in and report skipped coverage separately.
- [ ] Restart the app, verify persisted editor and database state, then close it and confirm its backend process exits. Repeat the lifecycle check after forcibly terminating the host.
- [ ] Run the relevant backend, frontend, and native-host checks. Document packaging commands, runtime layout, configuration, data migration, and startup troubleshooting. In the PR, distinguish automated results, manual release checks, and platforms still awaiting verification.

## Repository starting points

- `build.ps1`, `scripts/start-dev.ps1`, `scripts/debug-desktop.ps1`, `.vscode/launch.json`
- `hosts/windows/WindowsHost.csproj`, `hosts/windows/Program.cs`, `hosts/windows/AssistantPipe.cs`
- `hosts/macos/Sources/AppDelegate.swift`, `hosts/linux/main.c`
- `backend/app/main.py`, `backend/app/plugins/loader.py`, `backend/requirements.txt`
- `backend/app/database/connection_store.py`, `backend/app/modeling/model_library.py`, `backend/app/migration/projects.py`
- `web/src/api/sqlApi.ts`, `web/src/api/modelsApi.ts`, `web/src/api/migrationsApi.ts`
