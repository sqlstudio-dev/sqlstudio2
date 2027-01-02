<!--
Copyright (c) 2026 dev4fun. All rights reserved.

This program is free software; you can redistribute it and/or modify
it under the terms of the GNU General Public License, version 2.0,
as published by the Free Software Foundation.

This program is designed to work with certain software (including
but not limited to OpenSSL) that is licensed under separate terms, as
designated in a particular file or component or in included license
documentation.  The authors of MySQL hereby grant you an additional
permission to link the program and your derivative works with the
separately licensed software that they have either included with
the program or referenced in the documentation.
This program is distributed in the hope that it will be useful,  but
WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
the GNU General Public License, version 2.0, for more details.

You should have received a copy of the GNU General Public License
along with this program; if not, write to the Free Software Foundation, Inc.,
51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA
-->

# SQLStudio2

A shared React interface hosted in native desktop windows on Windows, macOS, and Linux. The frontend is built once; each host loads the static `web/dist` output with its platform's webview.

<p align="center">
  <a href="https://www.youtube.com/watch?v=1Cj7Jh_fcmU">
    <img src="https://img.youtube.com/vi/1Cj7Jh_fcmU/maxresdefault.jpg" alt="Watch the SQLStudio2 video on YouTube" width="720">
  </a>
</p>

For a GitHub issue-ready overview of the currently implemented editor features and limitations, see [the Markdown feature description](feature-description.md).

| Platform | Host | Webview |
| --- | --- | --- |
| Windows | C# / WinForms | Microsoft Edge WebView2 |
| macOS | Swift / AppKit | WKWebView |
| Linux | C / GTK 4 | WebKitGTK 6 |

## Build the React app

### PowerShell build script (all platforms)

Use PowerShell 7 (`pwsh`) on Windows, macOS, or Linux:

```powershell
# Build React and the native host for the current operating system (Release).
pwsh ./scripts/build.ps1

# Build, start the React development server, then open the native app.
pwsh ./scripts/build.ps1 -Start

# Build/start React only, without opening a native window.
pwsh ./scripts/build.ps1 -Target React -Start

# Build React only.
pwsh ./scripts/build.ps1 -Target React

# Build only the native host using the existing web/dist bundle.
pwsh ./scripts/build.ps1 -Target Native -Configuration Debug

# Explicit platform; run each command on that operating system.
pwsh ./scripts/build.ps1 -Platform Windows
pwsh ./scripts/build.ps1 -Platform macOS
pwsh ./scripts/build.ps1 -Platform Linux

# Reinstall locked frontend dependencies before building.
pwsh ./scripts/build.ps1 -InstallDependencies
```

The script works from any current directory when invoked by its path. It runs `npm ci` automatically if `web/node_modules` is absent, checks required build tools, and stops on a failed command. `All` means React plus the native host for the current OS, not cross-compiling three operating systems. Use separate Windows/macOS/Linux machines or CI runners to build all three hosts. Native prerequisites are listed below.

With `-Start`, builds finish first, then `scripts/start-dev.ps1` starts Vite at `http://127.0.0.1:5173`, waits for a successful response, and opens the native host. An existing notebook development server is reused. A different app occupying the port or a startup failure stops the launch. The host receives `ENDLESS_CONTROL_WEB_URL` and loads the development server with hot reload instead of its static bundle. All three native hosts support this environment variable; without it they load the built files as before. The native host starts and owns the repository's backend (`ENDLESS_BACKEND_DIR`, on the `backend/.venv` interpreter), on the port saved in `config.json` or the next free one, and gives the page its address and credential; see [doc/packaging.md](doc/packaging.md#backend-start-up). `-Target Native -Start` skips rebuilding React and opens the native app against Vite. `-Target React -Start` starts the backend on port 8000 and Vite, for a browser. The database must be started separately.

The React server runs in the background and remains available after closing the native window. New server logs are written to `build/logs/vite.log` and `build/logs/vite-error.log`; the script prints its PID, which you can stop with `Stop-Process -Id <PID>`. Windows build and development startup were verified; macOS/Linux require verification on their respective operating systems.

Windows output is `hosts/windows/bin/<Configuration>/net10.0-windows/WindowsHost.exe`, with React copied alongside it. macOS output is `hosts/macos/.build/<configuration>/endless-control-mac`. Linux output is `build/linux/<configuration>/endless-control`. For macOS/Linux, set `ENDLESS_CONTROL_WEB_ROOT` to the absolute `web/dist` path when launching. Close the Windows app before rebuilding the same configuration if its executable is locked.

Requires Node.js `^22.22.2 || ^24.15.0 || >=26.0.0` and npm.

```sh
npm --prefix web install
npm --prefix web run build
```

The output uses relative asset URLs so it can be loaded directly from disk by each native host.

## Diagnostics

Open **View → Diagnostics…** below Agents in the desktop app. The React panel uses WebView2 messages on Windows and the trusted local Python helper on macOS and Linux. Browser pages can submit catalogued events but cannot manage local files. The panel reads logs on the desktop machine. A remote API has its own files and configuration.

- **Events** lets you select a local time range with **From** and **Through**. Apply the range to remember it on this device. Both minutes are included. Empty bounds are open, and **All time** resets both. The range filters the viewer and performance statistics without changing what is recorded or exported. Drag the title bar to move Diagnostics, or drag an edge or corner to resize it. Double-click the title bar or use the maximize and restore button to toggle between the full application area and the previous position and size. Clicking the workspace keeps Diagnostics open. Drag a column edge or focus it and use the arrow keys. Double-click an edge to restore its default width. The window position, size and separate column widths for Events and Performance are remembered locally. Search for text or an operation ID and combine level, category and source filters. Select a row for JSON, copying and operation filtering. Auto-refresh runs every three seconds while visible.
- **Performance** shows count, mean, nearest-rank P95 and maximum duration for the filtered sample. Durations are per event. A request can have several correlated events. Debug logging includes completed requests, and requests lasting at least one second also generate a warning. Health checks and the diagnostic transport are excluded.
- **Logging** controls the global switch, default and category levels, file provider, optional subfolder under `Logs`, maximum file and directory sizes and retention. Use **Apply** to save changes, including resets. Other Windows instances check for changes every second. The backend reloads on the next local batch.
- **Export ZIP** includes matching files in the active folder. Windows prompts for a destination. WebKit hosts create a ZIP in the active folder and display its path. Clear removes closed log files after confirmation. Archives and previous subfolders are outside automatic cleanup.

The viewer scans files in order of last modification, reading each backwards. Use **Load more** for additional matching events. This pauses auto-refresh. Windows loads up to 1,000 events per batch and WebKit replies fit the helper's 64 KiB limit. Loaded entries are sorted by timestamp. Search and performance summaries cover the loaded entries. Refresh restarts the scan.

Logs are in the `Logs` subdirectory of `%LOCALAPPDATA%\SQLStudio2` on Windows, `~/Library/Application Support/SQLStudio2` on macOS, or `$XDG_STATE_HOME/SQLStudio2` (default `~/.local/state/SQLStudio2`) on Linux. Browser events go to the API machine. Windows sends web events to the trusted WebView2 host. For session and SQL requests the backend forwards events to that instance over a local named pipe, falling back to its own file. Search all files for the same `operationId` to follow an attempt. Startup and independent backend events have their own file.

File names use local date, time, role and process ID, for example `SQLStudio2-2026-12-22-150208-Desktop-1234.jsonl` or `SQLStudio2-2026-12-22-150208-Backend-5678_001.jsonl`. Timestamps inside the files are UTC. A new line holds one event. Rotated parts use numeric suffixes. The panel and retention also recognize older GUID names.

Example `logging.json` in the parent directory of `Logs`:

```json
{
  "enabled": true,
  "fileEnabled": true,
  "subfolder": "",
  "minimumLevel": "Information",
  "categories": { "Connections": "Debug", "Sql.Execution": "Warning" },
  "maxFileSizeMB": 20,
  "retentionDays": 14,
  "maxDirectorySizeMB": 500
}
```

The most specific category wins. Files roll daily and by size. Retention runs when opening new files and skips locked files, so the folder budget is approximate. Delivery is best effort with bounded queues. The Windows counter covers queue overflow for that instance. Logs are local diagnostic data and may be incomplete after a crash.

Register new event IDs, sources, levels and static messages in `backend/app/diagnostics.json`, embedded by `SQLStudio.Logging`. Use `logger.Record("WindowShown")` on a Microsoft `ILogger`, `record('ConnectionDialogOpened')` in React, or `Operation(http).record("ConnectionOpening")` in FastAPI. Extend the web event allowlists in TypeScript and Python together. Keep passwords, SQL, query results, profile names and raw exception text out of events. To add a destination, pass another Serilog registration such as `sinks => sinks.Sink(new MySink())` alongside `files.Configure` in the Windows host. Each destination receives its own asynchronous queue.

### Diagnostics validation

The regular backend and host tests cover settings, filters, legacy files, rotation, concurrent writers, exception handling and queue accounting. For optional load testing set `SQLSTUDIO_LOG_STRESS` to `100000` or `1000000` for the test process. Temporary files can use several hundred MB. From `backend`, run `.venv/bin/python -m unittest discover -s tests -p test_diagnostics.py -v` (Windows uses `.venv/Scripts/python`). From the repository root on Windows run `dotnet run --project hosts/windows.tests/HostTests.csproj -c Release`. Remove the variable after testing.

Burst tests submit events without throttling and check that written plus dropped equals submitted. Each queue holds 10,000 events. The backend also drains after every 2,000 events in a separate sustained run and requires zero losses. These queues prioritize application responsiveness and are unsuitable for audit records.

For a native smoke test on each platform, start the local API and host. Apply Debug to a fresh subfolder, connect to a test database and execute a query. Check the correlated events, timings, open-folder action and ZIP. Disable file output and verify writes stop. Restore defaults and check a second instance picks them up. Use a disposable subfolder to test clearing.

## Run a host

Run commands from the repository root after building the React app.

### Local agents

Choose **Agents** in the activity rail to open the Agents panel beside the editor or model canvas. Drag its left edge to resize it, or focus the edge and use the arrow keys. The panel is laid out like mStitch's Assistant: one tab per provider, **Codex** and **Claude Code**, like editor tabs. Click a tab, or use the arrow keys, Home and End, to switch. × on a tab, a middle click or Delete closes it and ends its conversation; the last tab cannot be closed, nor one that is working. **+** reopens a closed tab. A dot marks a tab that is working (pulsing), has a proposal to review, or needs attention. Closed tabs, the last chosen tab, each provider's model and Auto are remembered.

Each tab has a header with the provider, its status and **New conversation**. While a provider is not ready, the header says why and the tab shows its setup: **Sign in with ChatGPT** connects your Codex subscription in the system browser, and **Check again** rechecks after installing or updating a CLI. Below that is the conversation, then the composer.

A conversation starts on the document shown when you send its first message (a SQL Editor query, an Endless Console or an offline model), and stays bound to it. The header then shows that document and what it shares. If you switch to another document, the tab says the conversation is about the first one; switch back to continue, or start a new conversation about the shown one. Both tabs stay mounted while the other is shown, and hiding the panel keeps their conversations running, so Codex and Claude Code can work at the same time, on the same document or on different ones. Closing a conversation's document ends it and discards any proposal still under review.

The composer works the same in both tabs. Enter sends (Shift+Enter adds a line). **+** offers quick requests for the document kind and **New conversation**. The model button lists the models your signed-in account offers, as Codex (`model/list`) and Claude Code (its `initialize` response, which sends no prompt) report them, with the reasoning efforts each model accepts. Without a choice, the provider uses its default. **Auto** applies proposals as soon as they arrive, each as one undoable edit; otherwise each waits for **Apply** or **Reject**.

Both tabs are chats: your messages and the agent's streamed replies stay in the transcript, with any proposal below them. Each message is sent with the chosen model and effort. The send button turns into **Stop** while the agent answers (Esc does the same); the next message continues the conversation. You can keep editing while either works.

Agents read and propose through a fixed set of editor tools defined in `backend/assistant_tools.json`, with schemas, limits, error codes and examples. Codex and Claude Code use the same tools:

- **SQL Editor.** `read_sql_context` shares the selection, else the statement or T-SQL batch at the caret, up to 8,192 characters. It also shares the dialect, the default schema and schema names the editor has already loaded. It never runs catalog queries or shares result rows. `propose_sql_edit` replaces exactly the SQL that was shared; review the diff, then choose **Apply to query**. The change joins the editor's undo history. `propose_new_query` opens a new query document.
- **Endless Console.** `read_console_context` shares the input buffer and a summary of the last execution: its SQL, status, error and result shape. Rows are shared only when you check **Also share up to 5 rows of the last result**, with each value cut to 200 characters. `propose_console_input` places a statement in the input buffer and keeps the console history.
- **Database Modeling.** `read_model` shares schemas, tables, columns, keys, the active diagram and your selection. `read_model_types` shares the target engine's data types. `propose_model_changes` adds tables and columns, changes or removes columns, renames tables, adds foreign keys (including composite keys) and places tables on a diagram. The editor applies the steps with the modeling commands and validates the result with the target plugin offline. It then lists the affected objects and the generated DDL. **Apply to model** commits all steps as one undoable edit. A step that fails, or new validation errors, rejects the whole proposal and tells the agent why. This needs no saved connection.

Nothing an agent proposes runs SQL. Run statements yourself with the editor's or console's Run control. A proposal goes stale and is withdrawn as soon as you, or another agent, edit its document. An accepted proposal is applied once, however often Apply is clicked.

Install Codex CLI 0.173.0 or newer. The helper looks on PATH, including the native executable bundled with the Windows npm package. Set `ENDLESS_CODEX_EXECUTABLE` to an absolute native executable path to choose a specific installation. Endless Editor uses a dedicated Codex profile, so the first use requires signing in even if your regular CLI is already connected. Codex manages that profile under `EndlessEditor/codex` in Local App Data on Windows, Application Support on macOS, or the XDG data directory on Linux. Account eligibility and included usage are checked before a turn. Closing the Codex tab ends its conversation.

For Claude Code, install the published CLI (2.1.334 or newer) and sign in with your Claude account. If it is not signed in, the Claude Code tab offers **Sign in with Claude**, which runs the CLI's own `claude auth login --claudeai`; the browser sign-in and stored login belong to Claude Code, and Endless Editor never sees credentials. Set `ENDLESS_CLAUDE_EXECUTABLE` to an absolute executable path if the CLI is outside PATH and `~/.local/bin`.

Each Claude Code conversation runs the unmodified CLI in its stream-json print mode (`claude -p --input-format stream-json --output-format stream-json`), one process per conversation so it keeps the history. It starts with no built-in tools, none of your settings, hooks, plugins or MCP servers, no saved session, and permission mode `dontAsk` with only the bound target's editor tools allowed; a session that reports any other tool is stopped. Claude reaches the editor through a session-scoped MCP server that offers only those tools. Closing the tab or starting a new conversation ends Claude and its private editor endpoint; Codex keeps running. For distribution, review Anthropic’s commercial hosting terms and authentication conditions. [Claude Code hosting guidance](https://code.claude.com/docs/en/legal-and-compliance)

Set `ENDLESS_ASSISTANT_PYTHON` to the absolute path of a Python 3.12+ interpreter to override the host default. The development launcher selects the backend virtual environment when present. For a standalone Windows build, set the interpreter override to that environment. The Windows host copies the helper into the build output. On macOS and Linux, point `ENDLESS_CONTROL_WEB_ROOT` at the repository's `web/dist` directory so the host can locate `backend/assistant_helper.py`.

For transport tests, `ENDLESS_ASSISTANT_TEST_PROVIDER=1` enables a deterministic provider in the helper. The shared fixture in `tests/fixtures/assistant-session.json` exercises a read request, an edit proposal and cancellation without a provider account.

The standard backend suite also tests Codex over a scripted app-server pipe. To run the separate subscription acceptance test, sign in with a designated test account in the desktop app and set `ENDLESS_CODEX_LIVE_TEST=1` for the test process. From `backend/`, run the virtual environment's Python with `-m unittest discover -s tests -p test_assistant_codex.py -v`. The live case shares a synthetic `select 1;`, reviews the proposed edit, and interrupts a second turn.

For Claude Code, set `ENDLESS_CLAUDE_LIVE_TEST=1` and run `-m unittest tests.test_assistant_claude.SubscriptionAcceptance -v` from `backend/`. It uses the Claude Code sign-in of the machine for one short chat turn. Claude reads a synthetic model over the editor's MCP endpoint and proposes a rename, which the test rejects; it then checks that the turn completes with a reply and that closing the session leaves no Claude process. Claude Code works in an empty folder of the Endless Editor profile (`EndlessEditor/claude/workspace` under Local App Data on Windows); if that folder is not empty, a conversation uses a fresh private folder instead.

### Windows

Requires the .NET 10 SDK and the Microsoft Edge WebView2 Runtime.

```powershell
dotnet run --project hosts/windows/WindowsHost.csproj
```

The project copies `web/dist` into the app output directory. WebView2 NuGet references provide the host SDK; the Evergreen WebView2 Runtime must be installed on the machine running the app.

Host tests: window geometry on changing displays, `workspace.json`, the assistant pipes, the owned backend, and the
desktop app end to end (a test build of the host in a read-only install, driven through WebView2 and UI
Automation). See [doc/packaging.md](doc/packaging.md#regression-tests). They need `backend/.venv`
(`pwsh ./build.ps1 -Target Backend`), `web/dist` and an interactive desktop with the WebView2 runtime; set
`ENDLESS_SKIP_DESKTOP_TESTS=1` to leave out the desktop app tests.

```powershell
dotnet run --project hosts/windows.tests/HostTests.csproj
```

### macOS

Requires Xcode Command Line Tools and Swift 5.9 or newer. The app uses Apple's built-in WKWebView.

```sh
swift run --package-path hosts/macos
```

### Linux

Requires GTK 4, WebKitGTK 6.0, libsoup 3, Meson, and Ninja. On Debian/Ubuntu, install `libgtk-4-dev`, `libwebkitgtk-6.0-dev`, `libsoup-3.0-dev`, `meson`, and `ninja-build`.

```sh
meson setup build/linux hosts/linux
meson compile -C build/linux
./build/linux/endless-control
```

If the bundle lives elsewhere, set `ENDLESS_CONTROL_WEB_ROOT` to the directory containing `index.html` before launching the macOS or Linux host. Windows loads the bundle copied beside its executable.

### Host behavior

All three hosts behave the same way:

- **Trusted page only.** The web view shows the packaged app, or the development server named by `ENDLESS_CONTROL_WEB_URL`, which must be an HTTP(S) URL on this computer (`localhost`, `127.0.0.1` or `::1`). Navigation to any other page is blocked; `https` links and links that would open a new window go to the system browser.
- **Remembered window.** The main window's place, size and maximized/full-screen state are saved to the `mainWindow` section of `workspace.json` and restored on the next launch. A window saved on a display that is no longer connected moves onto a remaining one. Linux keeps only size and state, because GTK 4 does not let applications position windows.
  - Windows: `%APPDATA%\SQLStudio2\workspace.json`
  - macOS: `~/Library/Application Support/SQLStudio2/workspace.json`
  - Linux: `$XDG_CONFIG_HOME/sqlstudio2/workspace.json` (usually `~/.config`)
  - Earlier builds used `EndlessControl` (`endless-control` on Linux); that file is read until the new one exists.
- **Dark chrome.** The title bar and the web view background match the app's dark theme, so the window does not flash white while it loads.

## Development

### Branching and releases

- `develop` holds the next release and `main` holds released versions. Both require an approving review and a passing **CI result**. Use merge commits only for pull requests into either branch to keep their histories connected through releases and hotfixes. Start `feature/*` and `bugfix/*` from `develop`, open their pull requests back into `develop`, and delete each branch after merging.
- Start `release/X.Y.Z` from `develop` and set its version first with `python scripts/version.py set X.Y.Z`. Start `hotfix/X.Y.Z` from `main`. Open pull requests from each branch into both `main` and `develop`. In each case, merge into `main` before resolving conflicts in the other pull request, since fixes on the shared source branch also change the `main` pull request. Delete the branch after both merges. The **PR source branch** check on `main` accepts only these branches from this repository, with a plain SemVer version.
- If an unreleased `release/X.Y.Z` branch exists when you make a hotfix, open the hotfix pull requests into `main` and into that release branch instead of `develop`. Keep the release version when resolving the version conflict. The release back-merge brings the fix into `develop`.
- Use optional `support/*` branches for long-lived maintenance of older releases. Open maintenance pull requests into the applicable support branch.

CI runs on pushes and pull requests targeting `develop`, `main`, and `support/*`. It typechecks, tests, and builds the web app with Node 24, runs the Python 3.12 backend suite and builds the native hosts on Linux, Windows, and macOS, and runs the Windows host tests. **CI result** aggregates these checks. The Linux Python 3.14 run is advisory, and live database tests are opt-in. See the [CI workflow](.github/workflows/ci.yml).

The [Release workflow](.github/workflows/release.yml) packages and installs a Windows x64 MSI, macOS arm64 DMG and Ubuntu amd64 deb on fresh runners. Pushes to `develop`, `release/*` and `hotfix/*` run these checks. For a dry run, select **Actions → Release → Run workflow** on any branch. Manual runs use the same [signing settings](doc/packaging.md#signing) and never create or update a release.

Download all three installers and `SHA256SUMS` from `release-<version>` after the checks pass. The `installer-<runner>` artifacts include individual hashes and build details. See `acceptance-<runner>` for logs. Test artifacts are kept for 14 days.

To repeat the checks locally, run `pwsh ./build.ps1 -Target Package` (add `-AcceptWixEula` on Windows after reviewing the [WiX terms](doc/packaging.md#commands)). Install the result from `build/release/`, close the app and run the [acceptance script for your OS](doc/release-acceptance.md#automated-installer-checks).

CI checks that `VERSION` matches the release or hotfix branch name on pull requests into `main` and during release test builds.

Set the version with `python scripts/version.py set X.Y.Z`. The tool supports SemVer prereleases such as `1.1.0-rc.1`. Each major, minor, and patch component must be at most 65534 to fit in Windows assembly metadata.

Tag official releases `vX.Y.Z` on `main` or on the applicable `support/*` branch for an older release. Only a pushed tag matching `VERSION` creates a production build and a draft GitHub release. Protect version tags against updates and deletion. Rerun a failed tag workflow to refresh the assets while the release is still a draft. Publish it manually after all three installer checks pass and you have reviewed the draft. The workflow refuses to replace assets on a published release.

Cleanup removes caches from closed pull requests and artifacts from superseded CI pull request builds. Manual runs default to dry-run mode. See the [Cleanup workflow](.github/workflows/cleanup.yml).

### Local checks

From the repository root, run `pwsh ./build.ps1 -Target Test` for the web and backend suites and, on Windows with .NET 10 installed, the host tests. The local Windows host tests also require `python.exe` (Python 3.12 or newer) on `PATH` or `ENDLESS_ASSISTANT_PYTHON` set to the path of a Python 3.12 or newer interpreter. Run `pwsh ./build.ps1 -Target React` followed by `pwsh ./build.ps1 -Target Native -Configuration Release` to build the bundle and the host for your OS. To run the suites directly, use `npm ci`, `npm run typecheck`, `npm test`, and `npm run build` in `web/`, or run `python -m unittest discover -s tests -v` from `backend/` in a Python 3.12 venv with `requirements-dev.txt` installed.

### Debug the desktop app in VS Code (Windows)

Open the repository root in VS Code, install the recommended extensions (C#, Python, Python Debugger), and start **SQLStudio2: debug desktop (native + web + backend)** from Run and Debug (F5). It creates `backend/.venv` if needed, builds the Windows host in Debug, then starts and attaches to:

- the FastAPI backend under debugpy (port 8000; the debugged host owns no backend of its own, so the page uses port 8000 without a credential),
- the Vite dev server (port 5173),
- the native host (C#), loading Vite through `ENDLESS_CONTROL_WEB_URL`,
- the page inside WebView2 (TypeScript breakpoints, through remote debugging port 9222).

Stopping the session stops all four. If a port is still taken by an earlier run, `pwsh ./build.ps1 -Stop` stops this workspace's app, Vite and backend; add `-WhatIf` to `scripts/stop-dev.ps1` to only list them. `Backend: FastAPI (debugpy)` and `Web: Vite server` can also be launched on their own. `pwsh ./build.ps1 -Help` lists the build targets, including `Backend` (venv) and `Test` (web, backend and host tests).

To work on the React page in a browser with hot reload:

```sh
npm --prefix web run dev
```

The native hosts load the production bundle, so rebuild it after frontend changes before relaunching a host.


## SQL notebook

The left activity rail uses an infinity mark for the Endless Editor brand and SQL notebook entry; the notebook entry is highlighted while a connection is open.

The app opens on a **Connections** home: saved connections are shown as tiles grouped by database engine, each with an engine logo watermark from `web/src/assets/watermarks/` (MySQL, MariaDB, Oracle Database, PostgreSQL, SQL Server, QuestDB, InfluxDB, TimescaleDB, ClickHouse, and a generic database icon for engines without a dedicated logo). A plugin selects its logo through its `watermark` name; connections whose engine has no plugin fall back to their `type`, so an `mssql` entry already shows the SQL Server mark. The time-series engine watermark names are `questdb` (alias `quest`), `influxdb` (alias `influx`), `timescaledb` (alias `timescale`), and `clickhouse`; matching is case-insensitive. Logos do not add connector support: an engine still needs its own backend plugin to connect. Clicking a tile opens a popup menu with **Open in Endless Console** (the existing SQL notebook) and **Open in SQL Editor**. Choosing the tool then asks for the password; opening or dismissing the menu does not create a session.

The **Connections** button in the activity rail opens the shared panel of saved connection tiles. Each tool opens in its own workspace tab, such as `SQL: test` or `Console: test`; repeats are numbered. SQL Editor has a resizable left Navigator with adjacent **Schemas** and **Administration** tabs at the bottom, above connection information. Schemas reserves space for the active connection's schema browser; the backend currently has no metadata API, so browsing is explicitly marked unavailable. Administration offers engine-specific navigation inspired by Workbench and opens a separate document view beside Query 1. Administrative operations and server metrics are not implemented and are clearly marked unavailable; profile details are displayed without implying live server status. Endless Console retains its existing notebook layout.

Every tab has its own database session, SQL and results, even when several tabs use the same saved connection, so their transactions are independent. Switching tabs (click, or the arrow keys, Home and End in the tab strip) or returning to Connections never closes a session or discards SQL. Closing a tab (its close button, or Delete on the focused tab) ends that tab's session only and stops its live updates; a SQL Editor with text asks before discarding it. Cancelling the password dialog or a failed connection leaves other tabs untouched. Removing a saved connection that open tabs use asks first; those tabs keep their session and SQL, are marked PROFILE REMOVED, and cannot reconnect. **Add connection** opens a dialog listing every loaded connector plugin; **Import XML** reads a SqlStudio / MySQL Workbench `connections.xml` (GRT `db.mgmt.Connection` entries).

The prompt supports command recall with Up on the first line and Down on the last line. Down past the newest command restores the unfinished draft. Editing a recalled command creates a draft without changing the executed history. Modified arrows and selections keep their normal editing behavior. SQL syntax highlighting is shown both while typing and in executed statements (keywords, quoted text, comments, numbers, identifiers, and variables). This is highlighting, not SQL validation or schema autocomplete.

The active frontend is now a SQL-only React/TypeScript notebook. Executed statements stay read-only above one editable prompt. Ctrl+Enter or Cmd+Enter runs the prompt; while a query is pending the next prompt accepts a draft, execution and Clear are disabled, and a grid-shaped skeleton appears. Connection loading, session opening, and pending results show dark-theme placeholders with an indeterminate blue progress bar (no estimated percentage). Time-series refreshes keep existing charts/statistics visible with a progress indicator; an empty view shows a skeleton until the request finishes. Loading indicators expose accessible status/progress semantics, stop on success or error, and respect reduced-motion preferences. Results, warnings, and errors remain attached to their statement.

### Connections, plugins, and connection.json

- **Connector plugins** live in `backend/plugins/`. Every `*_connector.py` file there is imported at backend startup; it must define a module-level `plugin` instance of `app.plugins.base.ConnectorPlugin` (id, display name, default port, watermark, driver package, `connect`, `describe_columns`, `error_details`). Shipped plugins include MySQL and MariaDB (separate profiles sharing PyMySQL), PostgreSQL and QuestDB (psycopg 3), SQL Server (pymssql/FreeTDS), Oracle Database (python-oracledb Thin), ClickHouse (native TCP), and InfluxDB 3 (Flight SQL). A plugin whose driver is not installed still appears in the Add dialog, disabled, with the install hint. Broken plugin files are logged and skipped. `ENDLESS_PLUGINS_DIR` overrides the folder.

For Oracle Database, enter the listener host, port (default `1521`), username and service name. ClickHouse uses native TCP on `9000` or TLS on `9440`. For InfluxDB 3, enter the database and Flight SQL endpoint (default port `8181` for Core). Use `http://localhost` for a local plaintext endpoint or a hostname for TLS. Enter the API token at the session prompt. MariaDB uses port `3306` and existing `mariadb` profiles automatically use its plugin.

SQLite and DuckDB accept a path on the backend computer or `:memory:` for a temporary session. Microsoft Access opens an existing `.mdb` or `.accdb` file using the Windows Microsoft Access ODBC driver matching the backend architecture. H2 connects to a TCP server on port `9092`. Install a JVM and point `H2_JAR` to the JDBC driver, or put it at `share/h2/h2.jar` inside the backend virtual environment. TimescaleDB uses PostgreSQL credentials and port `5432`. For Snowflake, enter the account identifier, username and optional database. For Databricks SQL, enter the workspace hostname and SQL warehouse HTTP path, then supply the access token when opening the session.

Redis (redis-py) connects to one standalone server over TCP, default port `6379`. The username is optional and selects a Redis ACL user; leave it empty for password-only authentication. The **Logical database** field takes a number and defaults to `0`. Cluster and Sentinel discovery are not supported. Redis has no SQL, so its profiles open in the **Key Browser** instead of the console or SQL Editor. The Key Browser lists keys with cursor-based `SCAN` (at most 1,000 shown; refine the pattern for others), reads a key's type and expiry when you select it, and shows the Redis administration pages. It makes no SQL calls.

Choose **Edit connection** from the connection tile menu to update the saved name or endpoint. Open sessions keep their original connection. If the endpoint changes, open the updated profile to connect again.

#### Verified TLS and connection parameters

In **Add connection** or **Edit connection**, select **Require secure connection** to require encryption, a trusted certificate chain and a matching server hostname. Enter the port of the server's TLS listener. For a private CA, enter the path to its PEM certificate on the backend computer. Leaving the CA field empty uses the driver's trust configuration. Leaving the checkbox clear uses the connector's existing transport defaults. For example, ClickHouse still uses TLS on port 9440 and InfluxDB 3 still uses TLS for HTTPS endpoints.

MySQL, MariaDB, PostgreSQL, TimescaleDB, QuestDB (TLS-capable PGWire endpoints), Oracle Database (TCPS), ClickHouse, InfluxDB 3 and Redis expose this setting. Snowflake and Databricks SQL use HTTPS automatically. H2 and SQL Server currently use their existing driver configuration. SQLite, DuckDB and Access open local files.

The MySQL CLI equivalent is `mysql --ssl-mode=VERIFY_IDENTITY --ssl-ca=company-ca.pem --host=db.example.com`. SQL Studio calls Python drivers directly. Expand **Advanced parameters** in Add connection or Edit connection to set the options in the second column. Leave a field empty to use its default, or clear a saved value to restore that default on the next connection. The third column lists driver capabilities for reference.

| Engine | Advanced parameters in SQL Studio | Driver reference examples | Reference |
|---|---|---|---|
| MySQL, MariaDB | `connect_timeout`, `read_timeout`, `write_timeout`, `charset` | `connect_timeout`, `read_timeout`, `write_timeout`, `charset`, `sql_mode` | [PyMySQL](https://pymysql.readthedocs.io/en/latest/modules/connections.html) |
| QuestDB | `connect_timeout` | PGWire startup parameter support depends on the server. | [QuestDB PGWire](https://questdb.com/docs/reference/api/postgres/) |
| PostgreSQL, TimescaleDB | `connect_timeout`, `application_name`, `keepalives_idle` | `connect_timeout`, `application_name`, `keepalives_idle`, `sslrootcert`. Server support for startup parameters varies across PGWire implementations. | [libpq](https://www.postgresql.org/docs/current/libpq-connect.html#LIBPQ-PARAMKEYWORDS) |
| SQL Server | `appname` | `login_timeout`, `timeout`, `appname`, `charset`, `tds_version` | [pymssql](https://www.pymssql.org/en/stable/ref/pymssql.html) |
| Oracle Database | `tcp_connect_timeout`, `retry_count` | `tcp_connect_timeout`, `retry_count`, `retry_delay`, `wallet_location`, `ssl_server_cert_dn` | [python-oracledb](https://python-oracledb.readthedocs.io/en/stable/api_manual/connect_params.html) |
| ClickHouse | `connect_timeout`, `send_receive_timeout` | `compression`, `connect_timeout`, `send_receive_timeout`, `tcp_keepalive`, query `settings` | [clickhouse-driver](https://clickhouse-driver.readthedocs.io/en/latest/api.html) |
| InfluxDB 3 | `query_timeout`, `fetch_timeout` | Flight SQL options include `TIMEOUT_QUERY`, `TIMEOUT_FETCH`, `TLS_ROOT_CERTS`, `MTLS_CERT_CHAIN` and `MTLS_PRIVATE_KEY`. These are ADBC option names. | [ADBC Flight SQL](https://arrow.apache.org/adbc/current/driver/flight_sql.html) |
| Redis | `connect_timeout`, `socket_timeout` | `socket_connect_timeout`, `socket_timeout`, `ssl_ca_certs`, `client_name` | [redis-py](https://redis.readthedocs.io/en/stable/connections.html) |
| Snowflake | `warehouse`, `role`, `schema`, `network_timeout` | `warehouse`, `role`, `schema`, `login_timeout`, `network_timeout`, `session_parameters` | [Snowflake Python connector](https://docs.snowflake.com/en/developer-guide/python-connector/python-connector-api) |
| Databricks SQL | `catalog`, `schema` | `catalog`, `schema`, `session_configuration`, `http_headers`, `user_agent_entry` | [Databricks SQL connector](https://docs.databricks.com/aws/en/dev-tools/python-sql-connector) |
| H2 | `IFEXISTS` | JDBC URL settings include `MODE`, `IFEXISTS` and `SCHEMA`. The current dialog takes a plain database path. | [H2 features](https://h2database.com/html/features.html) |
| SQLite | `timeout`, `cached_statements` | `timeout`, `cached_statements`, `detect_types`, `uri` | [Python sqlite3](https://docs.python.org/3/library/sqlite3.html#sqlite3.connect) |
| DuckDB | `read_only`, `threads` | `read_only`, plus `threads` and `memory_limit` in the `config` dictionary | [DuckDB Python API](https://duckdb.org/docs/stable/clients/python/dbapi) |
| Microsoft Access | `timeout`, `readonly` | pyodbc connection options include `timeout`, `readonly` and `autocommit`. The Access ODBC driver handles the file path (`DBQ`) and optional database password (`PWD`). | [pyodbc](https://github.com/mkleehammer/pyodbc/wiki/The-pyodbc-Module) |

- **connection.json** (in the per-user data folder, see [doc/packaging.md](doc/packaging.md#per-user-state); override with `ENDLESS_CONNECTIONS_FILE`) stores `{ "version": 1, "connections": [...] }` with id, name, type, host, port, username, database, default flag, lastConnected, and non-secret options such as serverVersion/useSSL. **Passwords are never written**; they are requested when a tile is opened and held in memory only for that session's reconnects.
- **First start**: when connection.json does not exist the backend imports SqlStudio's `connections.xml` from `%APPDATA%\MySQL\SqlStudio` (Windows), `~/Library/Application Support/MySQL/SqlStudio` (macOS) or `~/.config/MySQL/SqlStudio` (Linux), or the path in `SQLSTUDIO_CONNECTIONS_XML`. If nothing is found it seeds one "Local development" entry from the DB_* environment variables below. Imports keep the GRT connection id, so re-importing the same file never duplicates entries; `password` parameters are dropped and unknown drivers are skipped.
- API: `GET /api/plugins`, `GET/POST /api/connections`, `DELETE /api/connections/{id}`, `POST /api/connections/import` (`{ "xml": "..." }`), and `POST /api/sessions` now takes `{ "connectionId", "password" }`. Connection failures return 503 with the driver's message (for example *Access denied*), unknown ids 404, unsupported engines 400.

### MCP server (AI agents)

`backend/mcp_server.py` is a separate local stdio MCP server. An MCP client (Claude Code, Claude Desktop, Cursor, …) launches it, so it works with the desktop app closed. It never listens on a network port. stdout carries only MCP messages; diagnostics go to stderr, never with passwords, hosts or users. It offers three tools:

| Tool | What it does |
|---|---|
| `list_connections` | The connections you shared: `id`, label and connector type, nothing else. |
| `inspect_schema(connection_id, schema?, table?)` | No arguments: the readable tables and views of every non-system schema (at most 500, with a `truncated` flag). With `schema`: that schema's tables (system schemas such as `information_schema` only when named; a SQLite file has the one schema `main`). Partitions are not listed (a partitioned table can have thousands); their parent carries a `partitions` count, and a partition is still reachable by its own `schema` and `table`. With `schema` and `table`: columns (name, type, nullable, default) and primary key. |
| `run_query(connection_id, sql, max_rows?)` | One read-only `SELECT`, `VALUES` or `WITH … SELECT` (MySQL and MariaDB also `TABLE`, `SHOW`, `DESCRIBE`, `EXPLAIN`; DuckDB also `EXPLAIN`, `DESCRIBE`, `SUMMARIZE`, `SHOW` and `FROM …`; SQLite also `EXPLAIN` and the catalog pragmas such as `PRAGMA table_info(t)`). Returns `columns` (name, type), `rows`, `row_count`, `truncated` and, when cut, `truncated_reason` (`rows` or `bytes`). |

`inspect_schema` and `run_query` support **PostgreSQL** (type `postgresql`), **MySQL**, **MariaDB**, **SQLite** and **DuckDB**. Other engines answer `Not supported yet for <type> connections.`; they follow one engine at a time.

**Client configuration.** Open **AI agent access (MCP)** in a connection's menu and choose **Copy client configuration**, then paste the result into the client's MCP settings. It looks like this (macOS/Linux; on Windows the interpreter is `backend\.venv\Scripts\python.exe`):

~~~json
{ "mcpServers": { "sqlstudio2": {
    "command": "/path/to/backend/.venv/bin/python",
    "args": ["/path/to/backend/mcp_server.py"],
    "env": { "ENDLESS_CONNECTIONS_FILE": "/path/to/connection.json" } } } }
~~~

The launch command is `python -I backend/mcp_server.py` with `ENDLESS_CONNECTIONS_FILE` pointing at the same `connection.json` the app uses (`-I`, isolated mode, is optional; the script finds its own `app` package). Claude Code can register it with `claude mcp add sqlstudio2 -e ENDLESS_CONNECTIONS_FILE=/path/to/connection.json -- /path/to/backend/.venv/bin/python -I /path/to/backend/mcp_server.py`.

**Share and revoke.** In the connection's menu choose **AI agent access (MCP)**, select **Read only access**, check the label agents will see, optionally enter the password and save. The server rereads `connection.json` on every call: setting the access back to **Off**, deleting the connection, or editing its host, port, user, database, TLS or parameters (which drops the grant) takes effect on the next call. Every grant has its own random `id`, which is the `connection_id` of the tools; an unknown, unshared or revoked id gets the same answer, `Unknown or unshared connection.`

**Password.** Looked up per call, first match wins: (1) the system keychain entry the sharing dialog stores (service `SQLStudio2`, account = the grant's `id`); (2) the environment variable `SQLSTUDIO_PASSWORD_<id>` in the client's `env` block, for machines without a usable keychain (the password is then readable in the client configuration); (3) none, for trust or peer authentication and `.pgpass`. The password is never written to `connection.json`, logged or returned.

**Read-only is enforced by PostgreSQL**, not by inspecting the SQL. Each call opens its own connection (`default_transaction_read_only=on`, `statement_timeout`, `application_name=sqlstudio2-mcp`), starts a `READ ONLY` transaction, runs the statement through a server-side cursor (`DECLARE … CURSOR`, which accepts one `SELECT`/`VALUES`-style query and rejects anything else, including a second statement) and always rolls back and closes. Because a session setting can be undone by whoever can run SQL, **use a dedicated database role that can only read**, for example:

~~~sql
CREATE ROLE sqlstudio_agent LOGIN PASSWORD '...' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
ALTER ROLE sqlstudio_agent SET default_transaction_read_only = on;
GRANT CONNECT ON DATABASE reporting TO sqlstudio_agent;
GRANT USAGE ON SCHEMA public TO sqlstudio_agent;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO sqlstudio_agent;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO sqlstudio_agent;
~~~

Grant `SELECT` only on what agents may see, and never add the role to `pg_read_server_files`, `pg_write_server_files`, `pg_execute_server_program` or a superuser role. `inspect_schema` lists only relations, and for a table only columns, the role may read.

The role must also have no `EXECUTE` on functions of extensions that open their own connection, such as `dblink`, `postgres_fdw` or `pg_background`: that connection does not inherit the read-only session settings. A role that holds only `SELECT` grants is the boundary; the session settings are a second layer.

**MySQL and MariaDB: the account must be read-only.** These servers cannot make a session read-only in a way the session cannot undo, and a stored procedure that runs `COMMIT` leaves a `READ ONLY` transaction and can write (verified on MySQL 8.4 and MariaDB 11.8). So the boundary is the database account: before every `run_query`, the server reads `SHOW GRANTS` for the login and its roles (on MySQL every role granted to it through `SHOW GRANTS … USING`, on MariaDB each granted role by activating it, then restoring the login's role) and **refuses the query unless every privilege is a read privilege**: `SELECT`, `USAGE`, `SHOW VIEW`, `SHOW DATABASES`, `REFERENCES`, `SHOW_ROUTINE` and the replication/binlog monitor privileges. `SELECT` and `SHOW VIEW` count only on other schemas than `mysql`, `performance_schema` and `sys`: on `*.*` or on any table of those three they refuse too, because `mysql` holds every account's password hash and the other two show the SQL text of other sessions. `PROCESS` refuses as well, because it shows the SQL text of other sessions. Anything else, at any level (global, schema, table, routine, column), refuses: `INSERT`, `UPDATE`, `DELETE`, `CREATE`, `DROP`, `ALTER`, `INDEX`, `TRIGGER`, `EVENT`, `EXECUTE`, `CREATE`/`ALTER ROUTINE`, `FILE`, `SUPER`, `LOCK TABLES`, `CREATE TEMPORARY TABLES`, `ALL PRIVILEGES`, `PROXY`, every `*_ADMIN` privilege, `WITH GRANT OPTION`, and any privilege this program does not know. Privileges granted to MariaDB's `PUBLIC` role count. If the grants cannot be read or understood, the query is refused too. The message is `This connection's database user can modify data; share a read-only user to enable queries.`; `inspect_schema` keeps working for such a connection. Create a user like this:

~~~sql
-- MySQL and MariaDB
CREATE USER 'sqlstudio_agent'@'%' IDENTIFIED BY '...';
GRANT SELECT ON reporting.* TO 'sqlstudio_agent'@'%';      -- only what agents may see; a column list also works: GRANT SELECT (a, b) ON db.t
~~~

Grant at schema, table or column level only. `GRANT SELECT ON *.*`, the common "read-only user" recipe, is refused: it would let the agent read the `mysql` schema, including the password hashes of every account, and send them to the model provider. Do not add `PROCESS` either. A `FEDERATED` table's `SHOW CREATE TABLE` can include the connection string of the remote server with its password, so do not grant `SELECT` on schemas that hold such tables to this account.

On top of the account check every call runs in `SET SESSION TRANSACTION READ ONLY` and `START TRANSACTION READ ONLY`, accepts one statement only (the multi-statement and local-file client flags are verified off), and starts with `SELECT`, `WITH`, `VALUES`, `TABLE` (MySQL), `SHOW`, `DESCRIBE`/`DESC` or `EXPLAIN` (never `EXPLAIN`, `DESCRIBE` or `DESC` followed by `ANALYZE`; executable comments such as `/*! … */` count as not starting with a keyword). `SHOW` is limited to `TABLES`, `FULL TABLES`, `COLUMNS`/`FIELDS`, `FULL COLUMNS`, `INDEX`/`INDEXES`/`KEYS`, `CREATE TABLE`, `CREATE VIEW`, `TABLE STATUS` and `DATABASES`/`SCHEMAS`, so `SHOW GRANTS`, `SHOW CREATE USER` (MariaDB prints the account's password hash there), `SHOW PROCESSLIST` and `SHOW VARIABLES` are refused. The optimizer hints `MAX_EXECUTION_TIME(…)` and `SET_VAR(…)` are refused as well. These are extra layers, not the boundary. The time limit is `max_execution_time` (MySQL, `SELECT` only) or `max_statement_time` (MariaDB) plus the watchdog, which cancels with `KILL QUERY` over a second connection. A cancel from the client or the watchdog is reported as cancelled even when the killed statement still returns normally (`SLEEP()` returns 1); a statement that the server cuts at its own time limit can return normally as well, so the limit is a bound on time, not a guarantee of an error. Results are read with an unbuffered cursor in the same adaptive batches as PostgreSQL; when a row or byte limit stops reading, the connection is closed instead of draining the rest, and the server stops the statement. `inspect_schema` reads `information_schema` with bound parameters (system schemas `mysql`, `sys`, `information_schema`, `performance_schema` only when named), which already limits the listing to what the account may see, down to single columns. A MySQL partial revoke (`REVOKE … ON …` in `SHOW GRANTS`) is ignored, so such an account may be refused although the revoke removes the privilege.

**SQLite and DuckDB: the file is opened read-only by the engine.** These connections need no account and no password. The connection's database field must name an existing file: an in-memory database cannot be shared, a missing file is never created (it answers `The database file was not found.`), and a relative path is taken from the MCP server's working directory, so use an absolute one. The saved driver options are all ignored (two profiles of one file must ask DuckDB for the same configuration). Nothing here depends on reading the SQL; the engines refuse writes and other files themselves.

- **SQLite** opens `file:<path>?mode=ro` (the path is percent-encoded, so nothing in it can add an option or change the mode) and installs an authorizer that allows reading only. It denies `ATTACH` and `DETACH` (no other file is reachable, and `VACUUM INTO` cannot write one), every write, transactions and savepoints, every pragma outside a short list of read-only catalog pragmas (`PRAGMA query_only = OFF` or `journal_mode` therefore do nothing; `database_list`, which prints the absolute path, is refused), and the functions that load code (`load_extension`, `fts3_tokenizer`). The attached-database limit is 0, a single string or blob may not exceed 64 MB, the schema is not trusted (views and generated columns cannot call unsafe functions), and `PRAGMA query_only` is on as an extra layer; the open mode and the authorizer are the boundary. `readfile`, `writefile` and the `zipfile`/`fileio` modules belong to the SQLite command-line shell and do not exist in Python's SQLite (a test checks this). SQLite accepts one statement per call. SQLite has no statement timeout, so a progress handler stops the statement at 30 seconds and the watchdog calls `Connection.interrupt()`. A SQLite result carries no column types; `type` names the storage class seen in the returned rows (`integer`, `real`, `text`, `blob`, `null`, or `mixed`). For a database in WAL mode, opening it read-only creates the `-wal` and `-shm` files beside it when no other program has them (the database file itself is never written).
- **DuckDB** is opened with `read_only=True` whatever the saved connection says, and the same call sets `enable_external_access=false` and `lock_configuration=true` (read back before any SQL runs; a connection that does not have them is refused). That blocks `COPY`, `EXPORT`, `ATTACH`, `read_csv`/`read_text`/`read_parquet`/`glob` and every file or URL, extension install and load, and persistent secrets (`allow_persistent_secrets=false`; `secret_directory` is `<file>.secrets`, which is never created, so the setting does not reveal the home directory), and the agent cannot `SET` the options back. Automatic extension install and load are off, the memory limit is 2 GB and temporary spill files are limited to 2 GB (they go to a `.tmp` folder beside the file, or fail when that is not writable). DuckDB runs every statement of a multi-statement string, so the SQL is parsed first and must be exactly one `SELECT` statement, or `EXPLAIN` of one (`WITH`, `VALUES`, `FROM …`, `DESCRIBE`, `SUMMARIZE` and `SHOW` are `SELECT` statements to DuckDB); `EXPLAIN ANALYZE` (also `EXPLAIN (ANALYZE)`) and `EXPLAIN` of any other statement are refused, because `ANALYZE` runs what follows it; `PRAGMA`, `CALL`, `SET`, `COPY`, `ATTACH`, `INSTALL` and the like are refused before they run. DuckDB has no statement timeout either: a timer interrupts the connection at 30 seconds, and the watchdog and a client cancel use the same `interrupt()`.
- **File lock (DuckDB).** DuckDB lets one program write a file or several programs read it, never both. While the desktop app or another program has the file open for writing, the tools answer `The database file is in use by another program …`; close it there or share a copy. Each call opens the file and closes it again, so an idle MCP server holds nothing. SQLite readers coexist with writers (a writer holding an exclusive lock gives `The database is locked by another program. Try again later.` after a few seconds).
- **What remains.** The agent can read everything in the file; that is what sharing it means. Share a copy if the file also holds data the agent must not see. DuckDB cannot hide where the file is: `SELECT path FROM duckdb_databases()` returns its absolute path (it is not shown in errors, the tool list or logs). DuckDB hands the driver whole chunks of up to 2,048 rows, so a table with multi-megabyte cells can use memory proportional to that even though only the first rows are returned and `memory_limit` does not cover it: select `substr(col, 1, 200)` or `length(col)` instead of such a column (SQLite only materializes the rows it returns). Spill files, if a big sort needs them, are written beside the database file (SQLite: in the temporary directory, where nothing but the 30-second time limit bounds their size: a large sort or recursive query can write many gigabytes there before it is cancelled).

**Limits** (fixed): 200 rows by default, 1,000 at most (`max_rows`); about 256 KB of serialized rows (the row that would not fit ends the result); text cells cut at 4,096 characters with a marker (`cells_truncated` counts them); statements up to 100,000 characters; 30 seconds per query on the server plus a client watchdog 5 seconds later that cancels through a separate connection (SQLite and DuckDB: `interrupt()` of the connection). The tools request at most one row beyond the row limit. They fetch one row first, then up to 32 at a time, targeting 64 KiB per fetch based on the largest input row seen so far. The byte budget limits the response rows. After tiny rows, a single batch can contain up to 32 unexpectedly large rows. Driver buffering and conversion can increase memory use further. A single huge cell (a multi-megabyte `text`, `jsonb`, `bytea` or `LONGTEXT` value) is still transferred whole by the database before it is cut, so select `left(col, 200)` or `length(col)` instead of such a column. The budget counts the rows as compact JSON; the result carries them as structured data plus one compact JSON text copy. At most 4 calls use the database at the same time; further calls wait up to 35 seconds for a free slot. When the MCP client cancels a call or disconnects, the running query is cancelled and its connection closed, and the next call works. Errors are short and generic (`Could not use the database…`); SQL errors keep PostgreSQL's own message about the statement, so an agent can fix it.

Example, as an agent sees it:

~~~text
list_connections()                          -> {"connections": [{"id": "9f2c41d07ab3e655", "name": "Reporting", "type": "postgresql"}]}
inspect_schema("9f2c41d07ab3e655")          -> {"schemas": [{"name": "public", "tables": [{"name": "orders", "kind": "table"}, ...]}], "truncated": false, ...}
inspect_schema("9f2c41d07ab3e655", "public", "orders")
                                            -> {"columns": [{"name": "id", "type": "integer", "nullable": false, ...}, {"name": "placed_at", ...}], "primary_key": ["id"], ...}
run_query("9f2c41d07ab3e655", "SELECT count(*) FROM public.orders WHERE placed_at >= now() - interval '7 days'")
                                            -> {"columns": [{"name": "count", "type": "int8"}], "rows": [[1284]], "row_count": 1, "truncated": false}
~~~

Tests: `backend/.venv/bin/python -m unittest tests.test_mcp_database tests.test_mcp_mysql tests.test_mcp_file_databases tests.test_mcp_server` (no database server; the SQLite and DuckDB tests use temporary files). The live checks need a PostgreSQL server where the login may create a schema and a role: set `MCP_PG_LIVE_TEST=1` and `MCP_PG_HOST`, `MCP_PG_PORT`, `MCP_PG_USER`, `MCP_PG_PASSWORD`, `MCP_PG_DATABASE`, then run `-m unittest tests.test_mcp_postgres_live -v` from `backend/`. The MySQL and MariaDB checks need an administrator login (they create and drop the databases `mcp_live_test` and `mcp_live_hidden` and the accounts `mcp_live_*`): set `MCP_MYSQL_LIVE_TEST=1` and `MCP_MYSQL_HOST`, `MCP_MYSQL_PORT`, `MCP_MYSQL_USER`, `MCP_MYSQL_PASSWORD`, `MCP_MYSQL_DATABASE` and run `-m unittest tests.test_mcp_mysql_live -v`; the server kind is detected. Design notes and the plan for other engines: [`doc/mcp-spike.md`](doc/mcp-spike.md).

### Start the app (PowerShell, from the repository root)

Requires Python 3.12+ and an existing MySQL, MariaDB, PostgreSQL, QuestDB, or Microsoft SQL Server server. Python 3.12 is the target for the packaged runtime.

~~~powershell
python -m venv backend/.venv
backend/.venv/Scripts/python -m pip install -r backend/requirements.txt
# Optional: seed connection used only when connection.json does not exist yet.
$env:DB_HOST = '127.0.0.1'
$env:DB_PORT = '3306'
$env:DB_USERNAME = 'root'
$env:DB_DATABASE = 'sakila'
# Start the API and frontend together.
./scripts/build.ps1 -Target React -Start
~~~

For API-only startup, run `backend/.venv/Scripts/python -m uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port 8000` from the repository root. Python packages: FastAPI, Uvicorn (standard extras), PyMySQL (RSA authentication extras), psycopg (binary), and pymssql (its wheels bundle FreeTDS, so no ODBC driver is needed). MySQL and MariaDB share the PyMySQL plugin; PostgreSQL and QuestDB share the psycopg transport but generate engine-specific time-series SQL. Run this way, nothing else owns the backend: a desktop host started without `ENDLESS_BACKEND_DIR` from a development build expects it on port 8000. Installed apps start their own (doc/packaging.md).

Environment overrides are DB_TYPE, DB_HOST, DB_PORT, DB_USERNAME, DB_DATABASE, DB_RESULT_LIMIT (default 1000 rows per result set), and DB_TIMESERIES_LIMIT (default 100000 rows per time-series fetch); they only shape the seed connection and the row limits — day-to-day connections come from connection.json. DB_PASSWORD is used by the opt-in live test only.

### QuestDB connections and time-series data

Restart the backend after adding a connector so it is discovered. In **Add connection**, choose **QuestDB**, enter the server host and its **PGWire port** (default **8812**, not the HTTP console port 9000), and supply the configured PGWire username. The Database field may be left blank to use `qdb`. Passwords are requested when connecting and are not saved. Saved profiles use type `questdb`; `quest` is also accepted.

The connector uses the existing `psycopg[binary]` dependency with autocommit and automatic statement preparation disabled for QuestDB. Timestamp, numeric, and symbol/string columns feed the existing chart detection and manual mappings. QuestDB timestamps are UTC; the connector returns explicit UTC offsets for timestamp values so the browser does not mistake them for local wall-clock times. PGWire/Python timestamp precision is microseconds; chart coordinates are milliseconds.

Query an existing table with a timestamp and one or more numeric measurements, then open **Time Series** or **Statistics**. Select a device/symbol column under **Series configuration** to split measurements into series. To try the chart without creating tables or writing data, run this read-only QuestDB query:

~~~sql
SELECT
    timestamp_sequence('2026-01-01T00:00:00.000000Z', 1000000) AS ts,
    concat('device-', cast(x % 2 as string)) AS device,
    220.0 + sin(x / 10.0) * 5.0 AS voltage,
    50.0 + cos(x / 15.0) * 0.1 AS frequency
FROM long_sequence(600);
~~~

This generates demonstration rows for the query only, not stored measurements. QuestDB supports polling and incremental timestamp filters, server-side `avg`, `sum`, `min`, `max`, and `count` aggregation with `timestamp_floor('<seconds>s', ts)`, and cancellation over PGWire. Bucketing uses a derived table and explicit grouping, so it also works for user queries without a designated timestamp required by `SAMPLE BY`. Native streaming is not advertised.

### Start the frontend (second terminal, repository root)

~~~powershell
npm --prefix web install
npm --prefix web run dev
~~~

Open http://127.0.0.1:5173. The backend allows Vite on `localhost` or `127.0.0.1` at ports 5173 and 5174 (its first fallback port). Restart the backend after changing the allowlist under *API request guard* below. In a browser the API defaults to http://127.0.0.1:8000; VITE_API_URL can override it at frontend build/start time. A desktop host that owns the backend gives the page the backend's actual address and its launch credential instead (`web/src/api/apiRuntime.ts`). Build with npm --prefix web run build (includes TypeScript checking). Tailwind 4 uses the official Vite plugin; theme tokens live in web/src/console.css. No remote fonts or mock database results are loaded by the application.

### API request guard

`backend/app/request_guard.py` checks requests before CORS and routing, including preflights. On desktop, CORS answers allowed preflights without a credential and permits the `X-Endless-Credential` header. The desktop backend requires the launch credential in that header for non-OPTIONS requests. Rejections are JSON `{"detail": ...}` with a fixed message that never repeats what the client sent.

- **Host.** Only `127.0.0.1`, `localhost` and `[::1]`, with the port the server listens on, are served; anything else (DNS rebinding through a foreign host name, a wrong port, a missing or repeated `Host`) gets 400. To serve another host name, list it in `SQL_API_ALLOWED_HOSTS` (comma separated, names without ports; the port must still match). Default: none.
- **Cross-origin requests.** The guard and CORS share the `ALLOWED_ORIGINS` list of `http://localhost:5173`, `http://127.0.0.1:5173`, `http://localhost:5174`, `http://127.0.0.1:5174` (Vite), `https://appassets.example` (Windows) and `sqlstudio://app` (macOS and Linux).
- **Same-origin requests.** The guard also accepts the API's own loopback origin, for example from its `/docs` page. The `Origin` must exactly match the request scheme, the validated `Host` name (`127.0.0.1`, `localhost` or `[::1]`) and the listening port, omitting port 80 for HTTP and 443 for HTTPS. For `http://127.0.0.1:8000`, both `http://localhost:8000` and `http://[::1]:8000` get 403. Adding a name to `SQL_API_ALLOWED_HOSTS` does not extend this exception or the CORS allowlist.
- **Other origins.** All other `Origin` values, including `null`, get 403. Requests without `Origin` are allowed unless they carry `Sec-Fetch-Site: cross-site`.
- **Body size.** The default is 16 MiB. Set `SQL_API_MAX_BODY_MB` to a whole number from 1 to 1024 MiB. An unset or blank value uses the default. Invalid values stop startup. The guard rejects oversized bodies with 413 and checks unknown-length bodies before calling the handler. For dump uploads (256 MiB), connection import (24 MiB), models (64 MiB) and migrations (256 MiB), it counts bytes as the handler reads the stream. A higher configured default raises these path limits too.

### Architecture and important files

- web/src/context/ConnectionsContext.tsx (`ConnectionsProvider`, `useConnections`) owns the saved profiles, engine plugins, their loading/error state and add/remove/import/reload, through web/src/reducers/connectionsReducer.ts and web/src/actions/connectionsActions.ts. It holds no session or editor state.
- web/src/context/WorkspacesContext.tsx (`WorkspacesProvider`) owns the open tabs (web/src/reducers/workspaceTabsReducer.ts: stable workspace IDs, tool, saved connection ID, active tab) and one web/src/workspaces/SqlWorkspaceSession.ts per tab. A session is an external store read with `useSyncExternalStore`: its own backend session (open/retry with the in-memory password, never in state or persisted), stale-response guards, duplicate-execution guard, and cleanup when its tab closes, the page hides or the app unmounts. Its state lives in web/src/reducers/sqlWorkspaceReducer.ts. `SqlWorkspaceContext` gives shared result components the workspace of the tab they render in. web/src/AppProviders.tsx mounts the providers for the app and tests.
- web/src/actions/sqlWorkspaceActions.ts performs execution through web/src/api/sqlApi.ts and dispatches explicit actions; clearing history does not reset the database session.
- web/src/models/sql.ts defines connection, plugin, session, execution, result, and error contracts.
- web/src/components/connections/ holds the connections home (engine groups, tiles, watermarks), the tile popup menu, the add-connection and password dialogs; web/src/components/ui/Modal.tsx is the shared dialog shell. web/src/components/sql-console/ contains the console, immutable history blocks, and replaceable textarea prompt; web/src/components/sql-editor/ the SQL Editor (query documents in a CodeMirror editor with the latest result each, and a Schemas/Administration navigator); web/src/components/schema/ the schema explorer, its icons (web/src/assets/schema-icons/) and context menus; web/src/components/workspace/ the tab strip, the tab view and the toolbar both tools share. web/src/components/results/ renders dynamic tables, command summaries, errors, and skeletons.
- backend/app/api/connections.py exposes the plugin list and connection CRUD/import; backend/app/api/sql.py exposes POST /api/sessions, POST /api/sessions/{id}/execute, POST /api/sessions/{id}/metadata (schema browser, see below), and DELETE /api/sessions/{id}. GET /api/health reports API availability, not database connectivity.
- backend/app/plugins/ defines the ConnectorPlugin contract and the loader; backend/plugins/ contains the engine plugins. backend/app/database/ holds the connection store, the connections.xml importer, one physical connection per session, its execution lock, and the session registry.
- backend/app/services/sql_executor.py executes SQL in a worker thread, consumes every result, caps retained rows, and normalizes errors through the session's plugin. backend/app/models/responses.py handles request models and JSON-safe cell values.
- web/src/timeseries/ is the framework-free time-series core: detection, timestamp parsing, dataset building/merging, downsampling, statistics, preference persistence, and the `useLiveQuery` controller. web/src/components/timeseries/ renders the result tabs, uPlot chart, live toolbar, series configuration, and statistics panel.

### Menu and Settings

A menu bar runs along the top of the window, in the browser and in the desktop hosts:
- **File:** **New Query** opens a query in the shown SQL Editor. **Save Model** saves the shown model (Ctrl+S in the model view).
- **Edit:** **Settings…** (Ctrl+, from anywhere) opens the Settings dialog.
- **View:** switches between Connections and Database Modeling, shows or hides the Agents panel, and toggles the SQL editor's Word Wrap, Minimap and Show Whitespace.

Menus work with the mouse or the keyboard: Enter, Space or Down opens a menu, the arrow keys move between items and menus, and Escape closes.

The Settings dialog groups settings by category, with a search field. Changes are a draft until **Apply** or **OK**; **Cancel** or Escape discards them, and **Reset to Defaults** sets the shown settings back as a draft. Invalid values are marked and not saved.
- **SQL Editor:** font size, word wrap, minimap, whitespace and the Select Rows limit.
- **Database Modeling:** whether a model view opens with snap to grid and relationship names on. The view's toolbar still changes them for that view.

Settings are kept in the browser profile under `endless.editor.settings`. The fields are defined once in `web/src/settings/settingsSchema.ts`.

### SQL Editor and schema explorer

A SQL Editor tab holds query documents (`Query 1`, `Query 2`, …) that share the tab's own database session. The editor is
**CodeMirror 6**; Monaco was evaluated first and rejected because it relies on web workers (which WebKit may refuse for pages
loaded from `file://`, as the macOS and Linux hosts did before they served the app as `sqlstudio://app`), is several MB larger, and cannot run in the jsdom test environment. The
reasoning is recorded in doc/sql_editor_task/implementation-plan.md.

- **Dependencies** (pinned in web/package.json): `@codemirror/state`, `view`, `commands`, `language`, `lang-sql` (MySQL dialect
  highlighting and keyword/built-in completion), `autocomplete`, `search` (find/replace), `lint`, `@lezer/highlight`,
  `@replit/codemirror-minimap` and `sql-formatter` (MySQL dialect). **No web workers and no CDN**: everything is bundled by Vite
  into web/dist. The SQL Editor (with CodeMirror) is a separate chunk loaded when a SQL Editor tab is first shown, and the
  formatter and minimap are loaded on first use, so the app's entry bundle stays small.
- **Running**: Ctrl/Cmd+Enter runs the selection, or the statement at the cursor; Ctrl/Cmd+Shift+Enter (Run All) runs every
  statement. Statements are found like the mysql client does: semicolons inside strings, quoted identifiers and comments do not
  split, and `DELIMITER` lines change the delimiter (they are not sent). Each statement is sent separately on the tab's session and
  the run stops at the first error. A stored program whose body is split by `;` (no `DELIMITER`) is refused with an explanation
  instead of being sent in fragments. Cancel stops the running statement where the engine supports it and skips the rest.
- **Editing**: MySQL highlighting, line numbers, active line, bracket matching, auto-indentation, multiple cursors (Alt+click,
  Alt+drag for rectangles), find/replace (Ctrl/Cmd+F), undo/redo per document, gutter diagnostics for problems detectable without a
  server (unterminated strings, identifiers and comments, unbalanced parentheses, split stored programs), Format (Shift+Alt+F;
  scripts with `DELIMITER` are not formatted). Tab indents; press Escape, then Tab, to move focus out of the editor.
- **Completion**: keywords and built-ins, plus schemas, the default schema's tables and views, `schema.` objects, `table.`
  columns and the columns of tables the statement mentions, from the tab's metadata cache: each level is fetched once, never per
  keystroke. Names that need it are inserted with backticks.
- **Preferences** (word wrap, minimap — off by default, font size, whitespace, preview row limit) are stored in localStorage
  (`endless.editor.settings`), like the visualization preferences. The documents of the first SQL Editor tab opened for a saved
  connection are saved per connection (`endless.editor.documents:<id>`) and restored next time; closing that tab discards them
  after confirmation.

The **Schemas** navigator lists, for MySQL and MariaDB connections (plugins whose `schemaBrowser` is true), every schema the
session may see (`INFORMATION_SCHEMA` applies privileges; nothing is hidden or hard-coded): Tables, Views, Stored Procedures and
Functions, then a table's Columns, Indexes, Foreign Keys and Triggers. Levels load when expanded (with loading, empty, failed
— including access denied — and Load more rows) and stay cached for the tab's session until Refresh; collapsing a loading level
abandons it. Expanded nodes are remembered per connection (`endless.schemaTree:<id>`). The tree supports the WAI-ARIA keyboard
pattern, a name filter over loaded objects, the default schema indicator, double click (tables and views open
`SELECT * … LIMIT <preview limit>` in a new document and run it; routines open `SHOW CREATE …`) and context menus: Set as Default
Schema, Refresh, Copy Name / Qualified Name, Create … templates, Select Rows, Select All Rows (asks for large tables), Show DDL,
Copy SELECT Statement, Insert into Editor, Show Column Details, Show Definition, CALL/SELECT templates, Alter Table… and Alter
Column… (templates opened unrun; the column template is pre-filled with its type and nullability) and Drop… for schemas, tables,
views, routines, triggers, table columns, indexes and foreign keys. Drop asks for confirmation and shows the exact statement, which
can instead be opened unrun; a schema must be confirmed by typing its name. A confirmed drop runs in a new query document and
reloads the affected tree levels. View/Edit Data is shown disabled: the result grid is read-only. Trees longer than 200 rows render
only the rows in view, so large schemas stay responsive; keyboard navigation still covers every row.

When a result set exceeds the row limit (`DB_RESULT_LIMIT`), the server still reads every row, so the connection stays usable, and
reports the total. The result then says, for example, "52,341 rows returned · showing the first 1,000".

`POST /api/sessions/{id}/metadata` (`{kind, schema?, table?, filter?, offset?, limit?}`) reads one level on the session's own
connection with driver parameters only (names are never interpolated), waits at most two seconds for a running query (then
answers `busy`), and reports failures as `unauthorized`, `disconnected`, `busy`, `unsupported` or `failed`. MySQL/MariaDB and
SQL Server browse schemas; other engines keep the "Schema browser unavailable" notice. For SQL Server the tree shows the schemas
of the connection's current database. The explorer writes its SQL in the dialect the plugin declares (`sqlDialect`): on SQL Server,
previews use `TOP (n)`, definitions use `sp_helptext`, and names use brackets. Actions the dialect cannot express are not offered:
SQL Server has no Set as Default Schema and no Show DDL for tables.

### Table designer

The table designer creates and alters tables. Everything engine-specific comes from the connection's plugin; see
[doc/table-designer-plugins.md](doc/table-designer-plugins.md).

**Opening it**
- **New table:** right-click a schema or its **Tables** folder and choose **Create Table…**. A `new_table — Table` document opens next to the query documents, on the tab's session.
- **Existing table:** right-click it and choose **Alter Table…**. The designer opens `people — Alter Table` with the definition the plugin read from the server. It keeps two models: the original and the edited definition.
- **Other table actions:** Show Create Statement (opens the plugin's DDL unrun), Copy DDL, Rename Table… (shows the statements and their consequence first) and Drop Table….
- **Fallback:** engines without a designer keep the CREATE TABLE template and SHOW CREATE.

**Sections**

Only the sections the plugin declares are shown, as tabs with problem counts. Basic properties (name, schema, comment) stay in the header.

| Section | What it edits |
| --- | --- |
| Columns | Spreadsheet grid with one empty insertion row, details below a resizable splitter, resizable columns. UQ is a one-column unique index. |
| Indexes | Insertion row; type, unique, UNIQUE constraint vs. index (SQL Server), ordered columns with ASC/DESC and prefix lengths, included columns, filters, comments. |
| Foreign Keys | Referenced schema, table and columns picked from the server's metadata; composite keys; the plugin's ON DELETE/UPDATE actions. Column types are checked against the referenced table. |
| Triggers | Timing, events, and a body in the SQL editor. |
| Partitioning | The plugin's methods and their settings: MySQL RANGE/LIST/HASH/KEY (and COLUMNS/LINEAR); SQL Server RANGE LEFT/RIGHT with a partition function and scheme, for new tables. |
| Options | Engine, character set, collation, row format and AUTO_INCREMENT on MySQL. Filegroup, compression, system versioning and memory optimization on SQL Server, as the server supports them. |

Collations are searchable lists from the server, filtered by the chosen character set. When the server's catalogs cannot be
read (permissions), names are typed and checked against a safe pattern, and the designer says so.

**Applying**

The plugin validates the draft and writes the SQL: CREATE for a new table, or a migration from the schema difference for an
existing one. **Apply** opens a review showing:
- the target connection, server and schema;
- the consequences, where data loss must be acknowledged;
- the SQL in an editable, highlighted editor.

Edited SQL runs exactly as written, split by the dialect (DELIMITER for MySQL, GO for SQL Server). Statements run one by one;
the output reports what completed. Afterwards the explorer refreshes and an altered table is read again as the new baseline.
**Revert** returns to the baseline.

**Saving and restoring**

Unfinished designs are saved with the query documents of the connection: local storage version 2, which still reads version 1.
A design saves:
- the original and edited definitions;
- the selected section;
- the column widths and splitter position.

Restoring never runs anything. A restored Alter Table design is compared with the table on the server first. If the table
changed, the designer offers to reload it or to keep the edits against the new definition. Apply stays disabled until then.
Passwords are never part of a design.

### SQL Server specifics

- **Batches.** Scripts are split at `GO` lines, as sqlcmd and SSMS split them:
  - any case, `GO n` repeats the batch, and a comment may follow;
  - GO inside strings, bracketed or quoted identifiers and comments (including nested block comments) is text.
  - Each batch is sent whole, so procedure and trigger bodies keep their `;`.
  - Run sends the batch at the cursor or the selection; Run All sends every batch in order on the same session.
- **Cancel** sends a TDS attention on the session's connection. The batch stops and the connection stays usable; the rest of the script is skipped.
- **UNIQUE constraints and unique indexes are told apart in the metadata.** Drop uses `ALTER TABLE … DROP CONSTRAINT` or `DROP INDEX` accordingly.
- **Live time-series queries** use the shared plugin interface: windowed `TOP (n)` queries and `DATEDIFF_BIG` buckets (SQL Server 2016+). Averages are computed as float.

### Database Modeling

The **Database Modeling** activity (the connected-tables icon in the rail) is a workspace of its own. It needs no
connection, and switching between it and Connections keeps each workspace's tabs.

**Home**
- **New Model:** asks for a name, description, author, target engine and version, default schema, and folder.
  - Engines and versions come from installed plugins that declare `modeling_versions()` and a table designer: today MySQL/MariaDB and SQL Server.
- **Open Model:** lists the models folder, or takes a typed path.
- **Import:** reads a `.sqlmodel` file and saves a copy in the models folder.
- **Recent models:** shown as cards with engine, version, counts, modification date and path. Each card can Open, Rename, Duplicate, Export, Reveal in File Manager, Remove from Recents (the file stays) and Delete File (after confirmation).
- **Unreadable models:** a missing or damaged recent model stays listed with the reason.

**Files**
- Models are versioned JSON `.sqlmodel` files (version 1): model metadata, target engine and version, schemas with tables (in the table designer's draft format), and diagrams. Every object has a stable id.
- Files never contain connection details or passwords.
- Writes are atomic: a synced temporary file replaces the target.
- A save based on an older revision than the file's is refused, so another window's save is never overwritten; Save As keeps both.
- Unsaved changes are autosaved as recovery copies and offered when the model opens again.
- The models folder defaults to `Documents/Endless Models`; `ENDLESS_MODELS_DIR` overrides it.
- Recents are kept in `modeling.json` (`ENDLESS_MODELING_FILE`) and recovery copies in `model-recovery/` beside it, in the per-user data folder.
- The desktop hosts have no native file dialog bridge yet, so paths are typed or chosen from the models folder.

**Model tabs**

Each open model has:
- a navigator of diagrams and tables, showing which tables the current diagram places;
- a diagram canvas;
- an inspector for the selection;
- **Overview**, with the model's properties, schemas and diagrams.

Canvas, built with [React Flow](https://reactflow.dev) (`@xyflow/react` 12.12.1, MIT):
- **Viewing:** pan, zoom, fit, minimap, grid, optional snap, rectangle and multi-selection. The viewport, active diagram and panel widths are remembered per model.
- **Tools:** Select (V), Pan (H) and Add Table (T); Escape returns to Select. Tool shortcuts are ignored while typing in a field or editor.
- **Table cards:** coloured header, aligned column rows with types and PK/UQ/NN/G markers, and per-column handles for relationships.
- **Adding:** with Add Table active, a click on the canvas opens the designer for a new table at that point; nothing is created until Apply. Tables can also be dragged from the navigator, or placed with its + button.
- **Editing:** double-click edits a table. A card's menu edits, collapses, locks, removes it from the diagram, or deletes the table from the model, after confirmation and from every diagram. Delete removes the selection from the diagram only.
- **Inspector:** a placement's position, colour, collapsed and locked state.

Each table is defined once and identified by id, so several diagrams can show it and renaming it updates every placement.
Placements store position, width, colour, collapsed and locked state.

The **table designer works offline** on model tables:
- The same sections and controls as connected mode, driven by the model's target plugin and version (`POST /api/models/designer/{capabilities,plan}`), with no server.
- Lists only a server can provide (collations, engines, filegroups) become typed values with validation, and the designer says so.
- Apply changes the model only, checking the name is unique in the schema; Revert restores the draft. The SQL preview shows the plugin's CREATE statement without running it.
- Foreign keys pick referenced tables and columns from the model. The plan request carries the referenced model tables (`references`), so the plugin checks column compatibility (MySQL: integer type and sign, decimal precision) as it does against a server.

**Relationships** are derived from foreign keys: the key in the child table is the only definition.
- **Drawing:** Crow's Foot ends on orthogonal paths from the referenced key row to the foreign key row; identifying relationships are solid, others dashed. Cardinality follows the child's keys, unique indexes and nullability (1:1 when the key columns are unique, optional when one allows NULL). Hover or selection highlights a relationship and shows its name (the tag button shows all names). Parallel keys take separate lanes; self-references loop on the right; collapsed cards attach at the header.
- **Routing:** right-click a line to add a bend; drag a selected relationship's bends, double-click one to remove it, or Reset Route. Bends are stored per diagram.
- **Creating:** the relationship tool (R) with 1:N, 1:1 or N:M, Identifying and Existing columns. Click the parent, then the child, or drag from a key row to a row of the child. The editor picks the referenced key (primary key or unique index), the child column for each key column — existing, or a new one created explicitly with the key column's type — name, actions, and identifying, one-to-one and optional. Identifying adds the columns to the child's primary key; one-to-one adds a unique index. N:M creates a junction table with both keys as its primary key, as one edit.
- **Keeping in step:** renaming a table, its columns or its schema updates the keys that reference it; deleting a table deletes the keys that referenced it (their columns stay), after saying how many.

**Notes and layers** belong to a diagram and generate no SQL. Notes (N) have text (double-click to write), colour, font size, size and lock. Layers (L) have a title, colour, opacity, border, size, visibility (hiding a layer hides what lies on it) and lock, and are stacked from the context menu or inspector; moving a layer moves what lies on it. The navigator lists layers with a visibility toggle.

**Undo and redo:** every change is one undoable edit — create, delete, rename, edit, relationships, moves, resizes, notes, layers, colours, routes and Auto Arrange. A drag or resize is one step, and typing in one field is one step. A new edit clears redo, up to 100 steps are kept per model, and undoing back to the saved state shows the model as saved.

**Auto Arrange** (toolbar) lays out the whole diagram or the selected tables, left to right or top to bottom, with chosen spacing: parents before children, with fewer crossings. Locked tables stay, layers holding arranged tables are refitted around them, and it runs only when asked, as one undoable edit. It is the editor's own layered layout, so it adds no dependency.

**Shortcuts, closing and reopening:**
- Saving: Ctrl/Cmd+S saves, Ctrl/Cmd+Shift+S saves as.
- History: Ctrl/Cmd+Z undoes; Ctrl/Cmd+Shift+Z or Ctrl+Y redoes.
- Selection and clipboard: Ctrl/Cmd+A selects all; Ctrl/Cmd+C, V and D copy, paste and duplicate. Pasted tables get new ids and free names, and keys between pasted tables point at the copies.
- Tools: V, H, T, R, N and L pick a tool; Escape cancels a tool, then the selection.
- Delete removes selected tables from the diagram, and deletes selected notes, layers and relationships.

**Export model** downloads a version 1 `.sqlmodel` including unsaved edits and each diagram’s remembered viewport. Add diagrams under **Overview → Diagrams**, then select one in the navigator. Use the plus beside a table to place its existing definition on the current diagram.

**Export image** downloads SVG or PNG of the entire active diagram, selected objects, or the current viewport. Entire diagram includes offscreen objects. Selecting both ends of a relationship includes the connecting line. Choose a scale from 0.5× to 4×, a solid or transparent background, and an optional grid. Large diagrams can use SVG to avoid the PNG raster limit of 32 megapixels or 16,384 pixels on either side.

Closing a dirty model prompts for Save, Discard or Cancel. Each open model autosaves independently after two seconds without edits. Reopening offers recovery when a newer copy exists. Restoring puts the recovered edits back into the model so they can be reviewed and saved.

The browser verification guide includes an offline workflow, screenshots, and measurements for diagrams of up to 1,000 connected tables. [Modeling verification](doc/modeling-verification.md)

**Validate** checks the entire model against the target Python plugin and version. The report links table errors to their definitions and lists checks that require a live server.

**Forward Engineer** validates the current model, including unsaved edits, and opens a read-only SQL preview with Copy SQL and Download SQL. The plugin generates schema and table definitions in dependency order. Foreign keys that need a table created later are added after the tables. SQL stays in the preview until you copy or download it.

**Reverse Engineer** on the Models home reads selected schemas and tables from a saved MySQL, MariaDB or SQL Server connection. Choose a target version, preview the definitions and any skipped or unresolved objects, then create the local model. The import carries the columns, keys, indexes, triggers and table options the plugin can read and arranges the tables on the diagram. Table rows, views, routines and unsupported catalog features are outside this import. Foreign keys whose targets were excluded stay in the model for review.

API: `GET /api/models` (home: folder, recents, engines), `GET /api/models/files`, `POST /api/models` (create), and
`POST /api/models/{open,read,save,save-as,rename,duplicate,import,delete,reveal,recents/remove,recovery/discard,engineering}`, `PUT /api/models/recovery`.

### Time series, statistics, and live queries

Every result set is shown inside a tab strip: **Data Grid** (the unchanged table), **Time Series**, **Statistics**, and **Visualize**. The grid is never replaced automatically; the other tabs light up when the result looks like time-series data and otherwise offer a manual column mapping.

**Detection** (`web/src/timeseries/detect.ts`) looks at the driver's normalised column `kind` first (`timestamp`, `date`, `number`, `string`, …, emitted by each plugin's `describe_columns`), then samples values for untyped or string columns (ISO/SQL date-times, numeric strings, epoch integers). Group candidates are low-cardinality columns such as device IDs. Column names are only a tie-breaker for integer epoch columns and never decide alone. The suggested mapping can be overridden in **Series configuration** (X axis, Y axis columns with optional right-hand axis, group by); a stored mapping is validated against the current columns.

**Timestamps**: offset-aware values (`…Z`, `…+02:00`, PostgreSQL `timestamptz`) are absolute. Naive values (MySQL `DATETIME`, PostgreSQL `timestamp`) are interpreted as *Local time* by default so they display exactly as the server stores them; switch *Naive timestamps are* to UTC when the database stores UTC. *Display time zone* controls axis and statistics formatting. Numeric epochs are classified by magnitude (s/ms/µs/ns).

**Chart** (`TimeSeriesChart.tsx`, uPlot, MIT, canvas): multiple series, line/area/bar/scatter/histogram, time X axis, left and right Y scales, drag-to-zoom, Ctrl/Cmd+wheel zoom at the cursor, Shift+wheel pan (a plain wheel keeps scrolling the notebook unless the panel is full screen), double-click or the toolbar button to reset, crosshair with a live legend acting as the synchronized tooltip, legend clicks to hide series, manual Y range, full screen, and PNG export. Data refreshes call `setData` on the existing instance, so zoom, hidden series, and axis choices survive each poll.

**Pipeline per refresh**: raw rows (retained up to *Retained samples*, acting as a ring buffer) → parse and group into series, sort out-of-order samples, collapse duplicate timestamps (last value wins), count nulls and unparseable timestamps → optional time range (relative to the newest sample) → optional aggregation (client-side bucketing, or server-side when enabled) → downsampling to *Max rendered points* shared across series using min/max buckets (default, keeps spikes and outliers) or LTTB → chart. The toolbar always distinguishes *points rendered* from the database row count and flags truncated results.

**Live modes** (`useLiveQuery.ts`): *Manual* runs once. *Polling* re-executes at the chosen interval using a timeout chain, so a slow query never overlaps the next one (overlaps are counted as skipped); Start, Pause, Resume, Stop, and Cancel are exposed, the last successful update time is shown, errors are displayed without discarding the existing data, and after three consecutive failures (or a lost session) polling pauses itself. *Streaming* only appears when a plugin lists it in `supportedLiveModes`; no shipped plugin does, and selecting it without a transport reports an error instead of pretending. Only read-only statements (`SELECT`, `WITH`, `SHOW`, `EXPLAIN`, `DESCRIBE`, `TABLE`, `VALUES`) are eligible for live modes or server-side wrapping — the backend enforces the same rule — so DML/DDL is never re-run automatically. Closing the notebook, switching connections, or changing the statement aborts in-flight requests and stops the loop; sessions are bound to a connection, so a tab can never poll through another connection's session.

**Polling strategies**: *Fetch new rows only* (incremental) asks the plugin to wrap the original statement as a derived table with `WHERE time >= <newest raw timestamp>` and merges the batch, dropping rows that duplicate the boundary; the raw cell text is echoed back verbatim so no time-zone conversion happens in transit. *Replace full window* re-runs the user statement as written. Server-side aggregation (when the plugin reports `serverSideAggregation`) sends the mapping to the plugin, which emits a dialect-specific bucket query; the generated SQL is always shown under *Plugin-generated SQL*. User SQL is never rewritten silently: wrapping only happens for these explicit options.

**Statistics**: KPI cards with the latest value per series plus a table with min, max, average, standard deviation, sample and null counts, first/last values and timestamps, and sample rate, all over the selected range. **Visualize** offers line, area, bar, scatter, and a 30-bin histogram of the current range.

**Preferences** are saved in `localStorage` under `endless.visualization:<connectionId>:<statement hash>` and restored whenever the same statement is executed again against the same connection.

#### Plugin capability negotiation

`ConnectorPlugin.visualization_capabilities()` returns (and `GET /api/plugins` exposes as `capabilities`):

~~~json
{ "timeSeries": true, "supportedLiveModes": ["polling"], "serverSideAggregation": true, "timeBucketing": true,
  "incrementalQueries": true, "latestValueQueries": false, "queryCancellation": true }
~~~

Plugins that do not override it get `supportedLiveModes: []` and `false` for every optional feature: results still render as charts, polling re-runs the plain statement, aggregation happens in the browser, and cancellation/server-side options are disabled in the UI. Shipped values: MySQL/MariaDB, PostgreSQL, QuestDB and SQL Server support polling, bucketing, incremental queries, and cancellation; none offers native streaming (MySQL has no push protocol for arbitrary queries and PostgreSQL LISTEN/NOTIFY is not a query stream).

#### Adding time-series support to a connector plugin

1. Emit `kind` in `describe_columns` so detection can trust metadata (`timestamp`, `date`, `time`, `number`, `boolean`, `string`, `binary`, `other`).
2. Override `visualization_capabilities()` to advertise what you implement.
3. Implement `time_series_query(spec: TimeSeriesQuerySpec) -> str`. The spec carries the user's read-only SQL plus `time_column`, `value_columns`, `group_column`, `aggregation` (`avg|sum|min|max|count`), `interval_seconds` (`None` means windowed pass-through used for incremental fetches), `since`/`until` (raw cell text), `since_exclusive`, and `limit`. Use `strip_statement` and `is_read_only_statement` from `app.plugins.base`, quote identifiers and literals with your dialect's rules, and keep every SQL fragment inside your plugin — MySQL uses `FROM_UNIXTIME(FLOOR(UNIX_TIMESTAMP(t)/n)*n)`, PostgreSQL uses `date_bin(make_interval(secs => n), t, '2000-01-01')` so `timestamp` and `timestamptz` keep their type; QuestDB uses `timestamp_floor('<n>s', t)` and explicit grouping; a future TimescaleDB plugin could use `time_bucket`.
4. Implement `cancel(connection, host, port, username, password)` if the driver can abort a running statement (psycopg: `cancel_safe()`; PyMySQL: `KILL QUERY` from a side connection, which is why the session keeps the password in memory only).
5. Implement `subscribe(connection, sql, on_batch)` and list `"streaming"` in `supportedLiveModes` only when a genuine push transport exists; the frontend then needs a matching transport before it will use the mode.

API: `POST /api/sessions/{id}/time-series` (`TimeSeriesQueryRequest`: `sql`, `timeColumn`, `valueColumns`, `groupColumn`, `aggregation`, `intervalSeconds`, `since`, `until`, `sinceExclusive`, `limit`) returns `{ "sql": <generated>, "result": <execution response> }` capped by `DB_TIMESERIES_LIMIT` (default 100000 rows, separate from the 1000-row grid limit). `POST /api/sessions/{id}/cancel` returns `{ "cancelled": true }` or 400 when the plugin lacks the capability.

The reference notebook was studied at D:/develop/_mysql_/shell-plugins/gui/frontend: inline execution contexts, result presentation, and the next prompt informed the behavior. Its class-based architecture was not copied. Obsolete App.jsx/main.jsx files were removed because extensionless imports could resolve to the old dashboard.

### Database session semantics

Each notebook creates one server-side session ID with one physical driver connection (PyMySQL or psycopg). Every command using that ID is serialized under that session's lock. USE, user variables, temporary tables, and explicit transactions therefore survive across commands where supported by the engine (QuestDB does not provide PostgreSQL's full transaction/session SQL semantics). No automatic reconnect or retry silently replays SQL or loses transaction state.

Connections start with autocommit enabled, matching an interactive SQL client. Ordinary writes commit immediately. START TRANSACTION, COMMIT, ROLLBACK, and SET autocommit work as normal SQL; the executor does not commit after every command. Closing a connection rolls back an outstanding transaction according to database behavior.

Results use an unbuffered cursor on MySQL and are drained in batches even after the display limit is reached; only the first DB_RESULT_LIMIT rows per result set are retained. This avoids unread-result failures on the next query. psycopg's default client-side cursor buffers the full result before the limit is applied. Decimal and unsafe BIGINT values are strings to preserve precision; binary values carry a size placeholder. CALL result sets are all displayed. PyMySQL does not expose SQLSTATE in its normal error interface, so sqlState is null for MySQL; PostgreSQL errors report their SQLSTATE as both code and sqlState.

A real provider unmount/page close attempts to delete the session. Backend shutdown closes all registered connections. Page-close delivery is best-effort; an abruptly killed browser may leave a connection registered until backend shutdown. Frontend history lives in memory and reload starts a new notebook. Run one backend worker: the registry is process-local.

### Verification

~~~powershell
npm --prefix web test
backend/.venv/Scripts/python -m pip install -r backend/requirements-dev.txt
Push-Location backend
.venv/Scripts/python -m unittest discover -s tests -v
# Optional: run against the configured real server.
$env:SQL_LIVE_TEST = '1'
# DB_DATABASE names a database where the schema browser check may create and drop its own objects.
.venv/Scripts/python -m unittest discover -s tests -p test_live_database.py -v
# Disposable servers for the live checks (Docker; SQL Server requires accepting its EULA). Use throwaway passwords.
#   docker run -d --name endless-live-mysql -e MYSQL_ROOT_PASSWORD=<pw> -e MYSQL_DATABASE=endless_live -p 127.0.0.1:33306:3306 mysql:8.4
#   docker run -d --name endless-live-mssql -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD=<Strong_pw1> -p 127.0.0.1:14333:1433 mcr.microsoft.com/mssql/server:2022-latest
#   (then CREATE DATABASE endless_live in SQL Server; optionally a MySQL account with only SELECT on endless_live for the permission check:
#    DB_RESTRICTED_USERNAME / DB_RESTRICTED_PASSWORD)
# Optional: SQL Server checks; MSSQL_DATABASE names a database where a table may be created in dbo and dropped.
$env:MSSQL_LIVE_TEST = '1'
$env:MSSQL_HOST = '127.0.0.1'
$env:MSSQL_PORT = '1433'
$env:MSSQL_USERNAME = '<login>'
$env:MSSQL_PASSWORD = '<password>'
$env:MSSQL_DATABASE = '<database>'
.venv/Scripts/python -m unittest discover -s tests -p test_live_database.py -v
# Optional: read-only QuestDB integration checks (use your configured credentials).
$env:QUESTDB_LIVE_TEST = '1'
$env:QUESTDB_HOST = '127.0.0.1'
$env:QUESTDB_PORT = '8812'
$env:QUESTDB_USERNAME = '<PGWire username>'
$env:QUESTDB_PASSWORD = '<PGWire password>'
.venv/Scripts/python -m unittest discover -s tests -p test_questdb.py -v
# Optional: Redis checks. They write and delete one key, sql-studio:test, in logical database 1.
# REDIS_PASSWORD, REDIS_ACL_USER/REDIS_ACL_PASSWORD and REDIS_TLS_PORT (a TLS listener with an untrusted certificate) add
# the authentication and certificate checks.
#   docker run -d --name endless-live-redis -p 127.0.0.1:6379:6379 redis:7.4 --requirepass <pw>
$env:REDIS_LIVE_TEST = '1'
$env:REDIS_HOST = '127.0.0.1'
$env:REDIS_PORT = '6379'
$env:REDIS_PASSWORD = '<password>'
.venv/Scripts/python -m unittest discover -s tests -p test_redis.py -v
Pop-Location
~~~

The live check uses temporary tables and connection-local variables against a connection seeded from the DB_* variables (DB_PASSWORD supplies the password). It checks USE, variable persistence, UPDATE, rollback, inline errors, truncation, and a subsequent query; it does not modify the sakila.actor table. The schema browser check creates two tables (with quoted names containing backticks), a view, a procedure, a function and a trigger in DB_DATABASE, browses them through the metadata API, runs SHOW CREATE TABLE, and drops them again. The table designer checks plan a table whose names contain reserved words, backticks and brackets,
run the plan, read the table back through the metadata API, and drop only that table. On MySQL/MariaDB they use DB_DATABASE; on
SQL Server they use dbo in MSSQL_DATABASE, together with the SQL Server schema browser. The alter checks create uniquely named tables, read them back, add and remove a column, an index and a foreign key, compare
a read definition with itself (no statements), rename the table, read DDL and catalogs, run invalid SQL, and cancel a long
statement; on SQL Server they also drop a UNIQUE constraint and a unique index. They drop only the tables they created. These
live checks passed against MySQL 8.4.11 and SQL Server 2022 (16.0.4325, Developer) containers. Run them once with each server
configuration.

QuestDB tests include plugin discovery, PGWire connection options and missing-driver handling, SQL quoting and validation, and frontend engine selection. Opt-in live tests use only `long_sequence` and read-only statements, with a temporary profile store: they verify UTC/text/binary timestamps, column kinds, all five grouped aggregations, incremental bounds, truncation, error recovery, cancellation, and session teardown. These live checks passed against QuestDB 10.1.0.

Implementation verification: production build passed, sixteen backend unit/API tests (executor, plugin loader and capabilities, read-only guard, dialect-specific time-series query generation, cancel and time-series endpoints, connection store, XML import, connections API, session API) and thirty-four frontend tests (notebook, connections home, time-series detection/time zones/nulls/grouping/ordering/duplicates/downsampling/statistics/preferences, live controller scheduling/overlap/abort/cleanup/failure handling, result tabs) passed. Against a live MySQL 8.0 server the Time Series, Statistics, and Visualize tabs, incremental polling (plugin-wrapped `WHERE ts >= …`), server-side one-minute bucketing with dual Y axes, and loop teardown on leaving the notebook were checked in a browser. A PostgreSQL round trip has not yet been run against a live server.

### Current scope

The Endless Console sends the whole prompt in one request. Support for multiple statements in that request depends on the driver. The SQL Editor runs scripts statement by statement, including client DELIMITER commands. Stored procedures may return multiple results. The display limit caps row count. Individual cells can still be large, and draining a large result can take time. `DB_TIMESERIES_LIMIT` sets the default per-fetch limit for time-series data. The retained-sample setting limits how much history the browser keeps. Schema browsing, table alteration, and verified TLS depend on connector support. Saved connections can be edited. Heatmaps, state timelines, event markers and annotations, and gauges remain future work for query-result time series. A virtualized data grid, result paging, durable SQL history, session expiration, data editing, OS credential storage, and native streaming transports also remain future work. Run the local API on loopback because it has no authentication.

Driver behavior reference: https://pymysql.readthedocs.io/en/latest/modules/cursors.html
Tailwind integration reference: https://tailwindcss.com/docs/installation/using-vite
