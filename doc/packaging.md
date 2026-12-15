# Release packaging

`pwsh ./build.ps1 -Target Package` builds an installable SQLStudio2 for the platform it runs on. Each package includes
the native host, the React bundle, the FastAPI backend with its connector plugins and assistant helpers, and a private
CPython runtime with the backend's dependencies. Users do not need Python, Node.js or a .NET runtime.

Packages are built and tested on their target platform. Nothing is cross-compiled.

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
  `pwsh ./build.ps1 -Target Lock` on each platform and commit the lock files. Only `windows-x64.lock.txt` exists so
  far. Generate the macOS and Linux locks on those platforms before packaging there.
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
  backend/assistant_*.py                 assistant helper, run as: <runtime python> -I backend/assistant_helper.py
  runtime/                               private CPython: python.exe (Windows) or bin/python3
```

The hosts look for the assistant interpreter in this order: `ENDLESS_ASSISTANT_PYTHON`, then the bundled runtime,
then `python.exe` or `python3` from `PATH` for development builds. The Linux host finds `web/dist` beside its
executable through `/proc/self/exe`. The macOS host prefers the bundle's resources over the working directory.

The Linux package adds `/usr/bin/sqlstudio2`, a desktop entry `com.endlesscontrol.desktop.desktop` and the icon. The
Windows MSI installs per machine and adds a Start menu shortcut. That shortcut has the same application user model
id as the running host.

## Per-user state

The backend never writes into the installation. Connection profiles (`connection.json`), modeling recents
(`modeling.json`), model recovery copies (`model-recovery/`) and migration projects (`migration-projects/`) live in:

| OS | Folder |
| --- | --- |
| Windows | `%APPDATA%\EndlessControl` (beside the host's `workspace.json`) |
| macOS | `~/Library/Application Support/EndlessControl` (beside `workspace.json`) |
| Linux | `$XDG_DATA_HOME/endless-control`, default `~/.local/share/endless-control` |

`ENDLESS_DATA_DIR` moves the whole folder. `ENDLESS_CONNECTIONS_FILE`, `ENDLESS_MODELING_FILE` and
`ENDLESS_MIGRATIONS_DIR` still move single items. Model files stay in `Documents/Endless Models`
(`ENDLESS_MODELS_DIR`).

### Migrating earlier state

Earlier versions kept this state in `backend/`. On start, the backend copies it into the per-user folder
(`app/user_data.py`):

- The originals in `backend/` are never changed or deleted.
- A file that already exists in the per-user folder is kept, because it is the newer one. Folders are merged file by
  file. Each copy is written to a temporary name and then linked into place, so a crash never leaves half a file.
- `legacy-migration.json` in the per-user folder records what was copied and what was kept. Once it exists, nothing
  is copied again, so a project deleted later does not come back. If any copy fails, no marker is written and the
  copy is retried on the next start.
- Items moved by an item override are not migrated.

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
- the API answers `/api/health`, `/api/models` and `/api/migrations`, and creates a DuckDB connection in the scratch
  folder and runs `select 40 + 2`;
- `connection.json` is written into the per-user folder, not the package;
- the assistant helper starts on the bundled interpreter and answers a request.

## Signing

These packages are not signed for distribution. The macOS app is signed ad hoc, which is enough to run it on the
build machine. Distributing it needs a Developer ID signature and notarization. Windows packages should be
Authenticode-signed before release.

## Troubleshooting

- **"No lock file for <target>"**: run `pwsh ./build.ps1 -Target Lock` on that platform and commit the lock file.
- **"The runtime archive's SHA-256 is …"**: the download does not match `python-runtime.json`. Nothing from it is
  used. Check the network or proxy, or update the pin deliberately.
- **`tar` errors on Windows**: packaging uses `%SystemRoot%\System32\tar.exe`. Another `tar` earlier on `PATH` is ignored.
- **WIX7015**: rerun with `-AcceptWixEula` after reviewing the EULA.
