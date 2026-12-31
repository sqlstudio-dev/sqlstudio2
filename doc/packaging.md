# Release packaging

`pwsh ./build.ps1 -Target Package` builds an installable SQLStudio2 for the platform it runs on. Each package includes
the native host, the React bundle, the FastAPI backend with its connector plugins and assistant helpers, and a private
CPython runtime with the backend's dependencies. Users do not need Python, Node.js or a .NET runtime.

Packages are built and tested on their target platform. Nothing is cross-compiled. Before a release ships, each
artifact goes through [release acceptance](release-acceptance.md), which also records the results so far.

| Target | Artifact (in `build/release/`) | Built with | Baseline |
| --- | --- | --- | --- |
| `windows-x64` | `SQLStudio2-<version>-windows-x64.msi` | .NET 10 SDK, WiX Toolset v7 (restored by `dotnet build`) | Windows 10 / 11 x64 with the WebView2 runtime |
| `macos-arm64`, `macos-x64` | `SQLStudio2-<version>-<target>.dmg` containing `SQLStudio2.app` | Swift 5.9+, Xcode command line tools | macOS 13+ |
| `linux-x64` | `sqlstudio2_<version>_amd64.deb` | Meson, Ninja, GTK 4 and WebKitGTK 6 development packages, `dpkg-deb` | Ubuntu 24.04 / Debian 13, x86-64 |

Each artifact gets a `<artifact>.sha256` file beside it. The version comes from `VERSION` (`scripts/version.py`).
The MSI and the app bundle use its numeric part. The .deb writes a prerelease as `1.1.0~rc.1`.

## Commands

```powershell
pwsh ./build.ps1 -Target Package                  # macOS, Linux
pwsh ./build.ps1 -Target Package -AcceptWixEula   # Windows, see below
pwsh ./build.ps1 -Target Lock                     # regenerate this platform's dependency lock
```

`Package` builds `web/dist` and the release host. It stages the application under `build/package/<target>/`,
smoke-tests the staged files with their own interpreter, and then builds the artifact.

**WiX licence.** WiX Toolset v7 requires accepting its Open Source Maintenance Fee EULA
(<https://wixtoolset.org/osmf/>). Organisations above its revenue threshold owe the maintenance fee. Without
`-AcceptWixEula`, the Windows package refuses to build. The switch passes `AcceptEula=wix7` to the installer build.

## Python runtime and dependencies

- The runtime is a [python-build-standalone](https://github.com/astral-sh/python-build-standalone) "install only
  stripped" build. Its version and the SHA-256 of each archive are pinned in `backend/packaging/python-runtime.json`.
  Downloads are cached in `build/cache/python/` and checked against that hash before use.
- `backend/packaging/<target>.lock.txt` pins every package by version and SHA-256. It is installed with
  `--require-hashes --no-deps --only-binary=:all:`, so a release never resolves anything new or builds from source.
  `pip check` must pass. pip is then removed from the runtime.
- To change dependencies or the runtime, edit `backend/requirements.txt` or `python-runtime.json`. Then run
  `pwsh ./build.ps1 -Target Lock` on each platform and commit the lock files. Release builds target
  `windows-x64`, `linux-x64` and `macos-arm64`. Generate a separate lock on an Intel Mac to package `macos-x64`.
- To regenerate all three release locks on GitHub, run **Actions → Dependency locks → Run workflow**.
  It also runs on pull requests that change requirements or packaging. Download the `lock-<target>` artifacts,
  extract the files into `backend/packaging/`, review the differences and commit the updated locks.
- Backend sources are precompiled with `--invalidation-mode unchecked-hash`. The read-only install directory never
  needs `__pycache__` writes.

## Runtime layout

All paths are resolved from the installed files. None depend on the working directory.

```text
<application>/                  Windows: C:\Program Files\SQLStudio2   Linux: /opt/sqlstudio2
                                macOS: SQLStudio2.app/Contents/Resources (host in Contents/MacOS)
  WindowsHost.exe | endless-control      native host (self-contained .NET on Windows)
  web/dist/                              React bundle
  backend/app/, backend/plugins/         FastAPI application and *_connector.py plugins (discovered at run time)
  backend/mcp_server.py                  external MCP stdio bridge, launched by an MCP client with the bundled runtime
  backend/assistant_*.py                 assistant helper, run as: <runtime python> -I backend/assistant_helper.py
  runtime/                               private CPython: python.exe (Windows) or bin/python3
```

The hosts look for the assistant interpreter in this order: `ENDLESS_ASSISTANT_PYTHON`, then the bundled runtime,
then `python.exe` or `python3` from `PATH` for development builds. The Linux host finds `web/dist` beside its
executable through `/proc/self/exe`. The macOS host prefers the bundle's resources over the working directory.

The Linux package adds `/usr/bin/sqlstudio2`, a desktop entry `com.endlesscontrol.desktop.desktop` and the icon.
On Ubuntu 24.04, the AppArmor profile in `/etc/apparmor.d/sqlstudio2` lets `/opt/sqlstudio2/endless-control`
create user namespaces for WebKitGTK's bubblewrap sandbox. The installer loads the profile when AppArmor
and its parser are available. Removal unloads it and purge deletes the configuration file.

The Windows MSI installs per machine and adds a Start menu shortcut. That shortcut has the same application user model
id as the running host.

## Backend start-up

The native host owns the backend. It starts the bundled interpreter on `backend/desktop_backend.py` before it loads
the page, waits until the backend is ready, and shows the page only after that. A development build has no
`backend/app` beside the host, so it starts no backend. `ENDLESS_BACKEND_DIR` names a backend folder for a host to own
anyway.

- **Port.** `backend.port` in `config.json` beside `workspace.json` (default `8000`):

  | OS | `config.json` |
  | --- | --- |
  | Windows | `%APPDATA%\SQLStudio2\config.json` |
  | macOS | `~/Library/Application Support/SQLStudio2/config.json` |
  | Linux | `$XDG_CONFIG_HOME/sqlstudio2/config.json` |

  The child binds `127.0.0.1` itself and keeps that socket for Uvicorn. When the port is in use, it tries the next one,
  up to 65535. Any other bind error ends start-up. Linux and macOS reuse the saved port while closed connections
  linger in `TIME_WAIT`. Windows and macOS check for wildcard listeners before binding loopback. On Windows the
  socket is exclusive and "Access denied" also counts as in use, because Windows reports exclusively held
  ports and excluded port ranges that way.
- **Readiness.** The host writes a random launch identifier and the launch's credential (see below) as the first line
  of the child's stdin. The child answers
  with one JSON line on its stdout once Uvicorn accepts connections (`ready`, with the port) or start-up failed
  (`error`, with a reason). The host accepts only its own child's report that carries its identifier. Something else
  answering `/api/health` on the port is never mistaken for the backend. Start-up is bounded by 60 seconds
  (`ENDLESS_BACKEND_READY_TIMEOUT`, 1 to 600).
- **Saving the port.** Once ready, the child writes the port it uses into `config.json` through a temporary file,
  keeping every other field. A file that is not valid JSON is never overwritten. If saving fails, the app runs anyway.
  The host reports the problem in the window and the previously saved port stays.
- **Cleanup.** stdin is the child's lifeline. When the window closes, the host closes stdin and waits up to 5 seconds,
  then ends the child. If the host dies, the pipe closes as well. On Windows the child also runs in a kill-on-close job
  object, which ends it and anything it started with the host. On Linux it gets `SIGTERM` when the host dies
  (`PR_SET_PDEATHSIG`).
- **Errors.** Start-up failures appear in the native window with **Try again** and **Close**, even when the page
  never loaded. A backend that stops later is reported the same way.
- **One instance.** Only one backend may use a per-user data folder. `app.main` locks `backend.lock` there before it
  reads any state. Without the lock, a second backend's start-up would mark the first one's running migration
  executions as interrupted (`ExecutionStore.recover`), and both would write the same files. A second backend exits
  with `already_running`. The hosts keep one app per user session as well: Windows hands a second launch over to the
  running window, GtkApplication does the same on Linux, and macOS activates the running app.

The backend logs to `logs/backend.log` in the per-user data folder.

## Page origin, API address and credential

- **Stable origin.** The packaged page has the same origin wherever the app is installed and whatever port the backend
  uses, so its storage (editor settings, workspace tabs, layouts) is kept:

  | OS | Page |
  | --- | --- |
  | Windows | `https://appassets.example/index.html` (WebView2 virtual host over `web/dist`) |
  | macOS | `sqlstudio://app/index.html` (`AppSchemeHandler`, a `WKURLSchemeHandler` over `Resources/web/dist`) |
  | Linux | `sqlstudio://app/index.html` (a WebKitGTK URI scheme registered as secure and CORS-enabled) |

  The backend's CORS policy allows these origins and the Vite development ports.
- **API address.** Before any page script runs, the host defines a read-only, frozen `window.__ENDLESS_DESKTOP__` with
  `apiUrl` (`http://127.0.0.1:<port>`) and `credential`. It does this only on the trusted page's scheme and host, in the
  top frame. `web/src/api/apiRuntime.ts` is the one place the page learns the backend's address. SQL, modeling and
  migrations all call `apiFetch`. Without a host's configuration, `VITE_API_URL` or `http://127.0.0.1:8000` is used, as
  in a browser on the Vite server. After **Try again**, the page is shown again with the new address.
- **Credential.** Each launch gets a fresh random credential (32 bytes). The host passes it to the backend on the
  private stdin pipe and to its own page through the script above. Page requests must carry it in
  `X-Endless-Credential` (`app/desktop_credential.py`). Anything else gets `401` before it reaches the API, including
  a simple cross-site `POST` from a web page in a browser. It is never written to a URL, a log or `config.json`.
  CORS preflights pass to the CORS middleware, which adds its headers to refusals as well.
- **External assistants.** At readiness the desktop backend writes a private `mcp-channel.json` in the user data
  folder with the port and an independent per-launch token for `/api/mcp/agent/` only. The stdio program reads it
  on each tool call and passes the random key from its client configuration (`ENDLESS_MCP_KEY` in `env`), and the
  backend limits the call to the one connection that issued the key. `connection.json` holds only hashes of these
  keys. Creating a configuration and decisions at `/api/mcp/consent` require the page credential.
- **Bridge.** The hosts already accept bridge messages (assistant, theme, splash) only from the trusted page.
  Navigation anywhere else is blocked or sent to the system browser.

| Launch | Backend owner | Port and readiness |
| --- | --- | --- |
| Installed app | the host | `config.json`, then the next free port; readiness over the child's stdout |
| `build.ps1 -Start` with a native host (All/Native) | the host (`ENDLESS_BACKEND_DIR` = `backend/`) | as for the installed app |
| `build.ps1 -Target React -Start` (browser) | `build.ps1` (`uvicorn`) | 8000; `/api/health` |
| VS Code **debug desktop** | the debugpy launch | 8000; `scripts/debug-desktop.ps1` waits for `/api/health` there; the host owns none |

## Regression tests

Every test uses temporary per-user folders, its own child processes and local fixtures (a DuckDB file, a fixture ASGI
app, the assistant's test provider). Nothing touches the real profile or needs a database server.

- **Launcher** (`backend/tests/test_desktop_backend.py`, every OS in CI): starts `desktop_backend.py` as a host does
  (`python -I`, handshake on stdin, report on stdout), with the fixture app or the real backend.
- **Windows host** (`hosts/windows.tests`, `BackendTests.cs`): `BackendProcess` with the real launcher, including a
  killed host.
- **Windows desktop app** (`hosts/windows.tests`, `DesktopTests.cs`): the real `WindowsHost.exe`, copied with
  `backend/` into a read-only `Program Files\SQLStudio2 test` folder. It runs with its own `APPDATA` and
  `LOCALAPPDATA`. The test build accepts page checks over redirected standard input and output and runs them
  through WebView2's in-process DevTools API. This requires no debugging port. The normal host build excludes
  the test handler. UI Automation checks the native window.

| Scenario | Covered by |
| --- | --- |
| First launch with no config | Desktop app: port 8000 when free, page loaded, its own API requests succeed, port saved. Launcher: 8000 when free. |
| 8000 and 8001 occupied | Launcher (`DefaultPortTests`, real backend): 8002, with SQL, modeling and migrations reached there and both listeners still usable. Desktop app and launcher: the same past occupied saved ports. |
| Another service answers `/api/health` | Launcher and desktop app: an impostor on the port is skipped and keeps answering. The host accepts only its own child's report. |
| Restart after fallback | Desktop app: the saved port is reused when free. When it is taken, page storage survives the new port and `config.json` keeps unrelated settings. |
| 65535 occupied, early exit, timeout | Desktop app: the error is shown in the window, the saved port is kept and no backend runs. Windows host: start-up error, timeout and a missing runtime, with the port released. Launcher: `ports_exhausted`, `startup_failed`. |
| Read-only or extended config | Desktop app: the app stays usable, the window reports it and the file is unchanged. Launcher: no temporary file left, damaged files never overwritten, unrelated fields kept. |
| Close, forced termination, second launch | Desktop app: closing ends the backend and frees the port. Killing the host does the same. A second launch hands over and starts no backend. Launcher: a second backend on the same data is refused and leaves a running migration alone. |
| Credential | Launcher: missing, wrong and cross-site requests get 401, and CORS allows only the app's origins. Desktop app: the page's own requests succeed, while requests without or with a wrong credential get 401. |
| Read-only install, spaces in paths | Desktop app: the whole app from a read-only install. Launcher (`InstalledLayoutTests`): read-only install with spaces, connector discovery, assistant helper, per-user writes, nothing written into the install. |

macOS and Linux run the launcher tests in CI. The Linux host's unit tests (`meson test -C build/linux/release`) cover
the page's language tags. The Release workflow also [tests each installed application](release-acceptance.md#automated-installer-checks).

## Per-user state

The backend never writes into the installation. Connection profiles (`connection.json`), modeling recents
(`modeling.json`), model recovery copies (`model-recovery/`) and migration projects (`migration-projects/`) live in:

| OS | Folder |
| --- | --- |
| Windows | `%APPDATA%\SQLStudio2` (beside the host's `workspace.json`) |
| macOS | `~/Library/Application Support/SQLStudio2` (beside `workspace.json`) |
| Linux | `$XDG_DATA_HOME/sqlstudio2`, default `~/.local/share/sqlstudio2` |

On Windows the host and the backend both read `%APPDATA%` from the environment, so they always agree on the folder.
The WebView2 profile, which holds the page's storage, is in `%LOCALAPPDATA%\SQLStudio2\WebView2`, never beside the
installed executable. `ENDLESS_DATA_DIR` moves the whole folder. `ENDLESS_CONNECTIONS_FILE`, `ENDLESS_MODELING_FILE` and
`ENDLESS_MIGRATIONS_DIR` still move single items. Model files stay in `Documents/Endless Models`
(`ENDLESS_MODELS_DIR`).

### Migrating earlier state

Earlier versions kept this state in `backend/`, and earlier builds named the per-user folders `EndlessControl`
(`endless-control` on Linux). On start, the backend copies state from both into the per-user folder
(`app/user_data.py`): first from the earlier per-user folder, then from `backend/`.

- The originals are never changed or deleted.
- A file that already exists in the per-user folder is kept, because it is the newer one. Folders are merged file by
  file. Each copy is written to a temporary name and then linked into place, so a crash never leaves half a file.
- `legacy-migration.json` in the per-user folder records what was copied and what was kept. Once it exists, nothing
  is copied again, so a project deleted later does not come back. If any copy fails, no marker is written and the
  copy is retried on the next start.
- Items moved by an item override are not migrated. With `ENDLESS_DATA_DIR`, the earlier per-user folder is not
  read.
- `previous-folder-migration.json` records the copy from the earlier per-user folder. Its `legacy-migration.json`
  comes along, so state it already took from `backend/` is not copied again.
- The launcher copies the earlier `config.json` (`$XDG_CONFIG_HOME/endless-control` on Linux) when there is none yet,
  so the saved port and other settings carry over. The hosts read the earlier `workspace.json` until they write the
  new one.
- Page storage (editor tabs and workspace state) lives in the web view's profile. On Windows, the host copies
  `%LOCALAPPDATA%\EndlessControl\WebView2` without its caches into `%LOCALAPPDATA%\SQLStudio2\WebView2` once, before
  WebView2 starts (`hosts/windows/WebViewProfile.cs`). It copies through a staging folder and renames it into place.
  If the copy fails, for example while an earlier build still runs, that launch uses the earlier profile in place and
  the copy is retried on the next start. WebKitGTK keeps its profile in `~/.local/share/endless-control`, named after
  the unchanged executable, and WKWebView keys it by the unchanged bundle identifier, so nothing moves there.

## Connectors and external prerequisites

The smoke test loads every `*_connector.py` from the staged package and imports each bundled driver. On Windows x64
all of these load: MySQL, MariaDB, PostgreSQL, TimescaleDB, QuestDB, SQL Server, Oracle (thin mode), ClickHouse,
InfluxDB (Flight SQL), DuckDB, SQLite, Snowflake, Databricks and Redis.

Some features need software installed separately:

| Connector or feature | Needs |
| --- | --- |
| H2 | A Java runtime (JVM) and the H2 JAR (`H2_JAR`, default `<runtime>/share/h2/h2.jar`). JPype and JayDeBeApi are bundled. |
| Microsoft Access | Windows and the Microsoft Access Database Engine ODBC driver. pyodbc is bundled on Windows only, and the connector reports itself unavailable until the driver is installed. |
| MySQL export and restore | The MySQL client tools (`mysqldump`, `mysql`) on `PATH`. |
| Oracle thick mode | Oracle Instant Client. Thin mode, the default, needs nothing. |
| Assistant agents | The Codex or Claude command line tools, as for development builds. |

## Smoke test

`scripts/package_smoke.py` runs on the staged package's own interpreter with `-I`. Its working directory and its
per-user state folder are outside the package and have spaces in their names. It checks that:

- every connector plugin is discovered, and every bundled driver imports (external prerequisites are reported, not failed);
- the backend starts as a host starts it (`desktop_backend.py`), moves past an occupied saved port and saves the port
  it chose, answers `/api/health`, `/api/models` and `/api/migrations`, creates a DuckDB connection in the scratch
  folder, runs `select 40 + 2` and shuts down when its lifeline closes;
- the bundled MCP bridge, started with a new client configuration of that connection, lists only it over stdio through
  the running backend;
- `connection.json` is written into the per-user folder, not the package;
- the assistant helper starts on the bundled interpreter and answers a request.

## Signing

By default Windows and Linux packages are unsigned and the macOS app has an ad hoc signature.
To enable distribution signing in the Release workflow, a maintainer must first create and protect the
GitHub environment `release`. Require review of the exact revision before signing, including manual branch
runs. Add these **environment secrets** before setting the **repository variable** `RELEASE_SIGNING` to `true`.

Signing applies to test builds too. Allow deployments from branches `develop`, `release/*` and `hotfix/*`,
tags `v*`, and any other branch used for a signed manual run. Before pushing the first release tag, run
**Actions → Release → Run workflow** with signing enabled and confirm all installed applications pass,
including the macOS backend and its native dependencies under hardened runtime.

| Platform | Secrets in `release` |
| --- | --- |
| Windows | `WINDOWS_PFX_BASE64` (base64 code-signing PFX with private key), `WINDOWS_PFX_PASSWORD` |
| macOS | `MACOS_P12_BASE64` (base64 Developer ID Application certificate and private key), `MACOS_P12_PASSWORD`, `APPLE_ID`, `APPLE_PASSWORD` (app-specific), `APPLE_TEAM_ID` |

Only the signing job uses this environment. It receives the staged application after the package smoke test.
On Windows, SignTool signs `WindowsHost.exe` before WiX builds the MSI, then signs the MSI. Both signatures
use RFC 3161 timestamps and are verified. On macOS, a temporary keychain supplies the identity for signing
the bundled native code and app with hardened runtime. The job then creates and signs the DMG, waits for
Apple to accept it and staples the ticket. A signing failure blocks the release. Linux always builds unsigned.

## Troubleshooting

- **"No lock file for <target>"**: run `pwsh ./build.ps1 -Target Lock` on that platform and commit the lock file.
- **"The runtime archive's SHA-256 is …"**: the download does not match `python-runtime.json`. Nothing from it is
  used. Check the network or proxy, or update the pin deliberately.
- **`tar` errors on Windows**: packaging uses `%SystemRoot%\System32\tar.exe`. Another `tar` earlier on `PATH` is ignored.
- **WIX7015**: rerun with `-AcceptWixEula` after reviewing the EULA.
- **"SQLStudio2 could not start"**: the window names the reason and, when there is one, `logs/backend.log`.
  - `already_running`: another backend uses the per-user data folder. That can be another session or a development
    server started without `ENDLESS_DATA_DIR`.
  - `ports_exhausted`: no free port from the saved one up to 65535. Lower `backend.port` in `config.json`.
  - `bind_failed`: the loopback interface refused the port for another reason.
  - `timeout`: the backend took longer than `ENDLESS_BACKEND_READY_TIMEOUT` seconds.
  - `exited` or `startup_failed`: see the log.
- **"could not remember its port"**: `config.json` is read-only or is not valid JSON. The app works; fix or delete the
  file so the next start begins at the right port.
