# Release acceptance

The checks a release must pass on each platform before it ships, and the results recorded so far. Building and the
automated tests are described in [packaging.md](packaging.md).

## Status

| Platform | Artifact | Automated checks | Installed and launched | Result |
| --- | --- | --- | --- | --- |
| Windows 11 Pro 10.0.26300, x64 | `SQLStudio2-2.0.0-windows-x64.msi` (sha256 `b702d634…61fa69`) | passed | developer machine, **not a clean install** | passed, 2026-12-15 |
| Windows 10/11, x64, clean | same | — | not yet | **awaiting verification** |
| macOS 13+, arm64 and x64 | `SQLStudio2-2.0.0-macos-<arch>.dmg` | not run: lock files and build need a Mac | not yet | **awaiting verification** |
| Ubuntu 24.04 / Debian 13, x64 | `sqlstudio2_2.0.0_amd64.deb` | not run: lock file and build need Linux | not yet | **awaiting verification** |

## Automated results (Windows, 2026-12-15, commit `4fe867c` plus the working tree)

| Check | Result |
| --- | --- |
| `pwsh ./build.ps1 -Target Package -AcceptWixEula` | MSI built; the package smoke test passed on the staged files |
| Package smoke test against the installed copy in `C:\Program Files\SQLStudio2` | passed |
| Backend tests (`backend/tests`) | launcher, credential, per-user state and migration tests pass. 17 modules fail to import because Starlette's test client wants `httpx2` (pre-existing, unrelated) |
| Windows host tests, including the desktop app end to end (`hosts/windows.tests`) | passed |
| Web tests, type check, build (`web`) | passed (run from a `D:\` working directory; see packaging.md) |

## Manual results: Windows, developer machine

Installed with `msiexec /i` (per machine, UAC approved), then checked with `scripts/release_acceptance_windows.py`.
That script launches the app through `C:\ProgramData\Microsoft\Windows\Start Menu\Programs\SQLStudio2.lnk` from
outside the repository.

| Check | Result |
| --- | --- |
| Default port 8000 held by another program | the backend used 8001 and saved it to `%APPDATA%\SQLStudio2\config.json` |
| Page origin | `https://appassets.example` |
| Real query through the packaged page (DuckDB fixture: create a table, `select answer`) | returned 42 |
| Restart | reused port 8001; page storage and the connection with its table were still there; the React UI listed the connection |
| Normal close | host and backend exited, port released |
| Forced termination of the host (`Stop-Process -Force`) | backend exited, port released |
| Earlier per-user folder (`%APPDATA%\EndlessControl`) | left unchanged; its `config.json` was adopted. It held no backend state, so nothing else was copied |

Connector drivers, from the installed app:

| Connector | Result |
| --- | --- |
| clickhouse, databricks, duckdb, influxdb, mariadb, mysql, oracle, postgresql, questdb, redis, snowflake, sqlite, sqlserver, timescaledb | driver loaded |
| access | driver loaded; available because this machine has the Microsoft Access Database Engine ODBC driver |
| h2 | unavailable as documented: needs a JVM and `H2_JAR` |

Live database tests (`SQL_LIVE_TEST=1`, `QUESTDB_LIVE_TEST=1`) were not run. Only driver loading was checked, not
connections to real servers.

## Procedure

Run on a clean machine or VM, as a user without administrator rights except for installing. Record the OS, the
architecture, the artifact and its SHA-256, and each result in the tables above.

1. **Verify and install the artifact.** Compare the SHA-256 with the `.sha256` file.
   - Windows: open the MSI.
   - macOS: open the .dmg and drag `SQLStudio2.app` to Applications. It is signed ad hoc only, so allow it in System
     Settings › Privacy & Security.
   - Linux: `sudo apt install ./sqlstudio2_<version>_amd64.deb`.
2. **Hold the default port.** `python -c "import socket,time; s=socket.socket(); s.bind(('127.0.0.1',8000)); s.listen(); time.sleep(3600)"`.
3. **Launch through the OS launcher,** not from a terminal in the repository: the Start menu, Finder or Launchpad, or
   the application grid. Check that the window shows the app and not a start-up error.
4. **Run a real query in the UI.** Add a DuckDB connection to a new file in your home folder and run `select 40 + 2`.
   The result must be 42. Then check `backend.port` in `config.json`: it must not be 8000.
   - Windows: `%APPDATA%\SQLStudio2`
   - macOS: `~/Library/Application Support/SQLStudio2`
   - Linux: `~/.config/sqlstudio2`
5. **Check the drivers.** Open the new-connection dialog: every connector except H2, and Access outside Windows,
   should be available. List missing prerequisites per connector; doc/packaging.md lists the expected ones. For a
   deeper check, run `<install>/runtime/<python> -I scripts/package_smoke.py <install> <scratch folder>` from a copy
   of the repository's `scripts` folder.
6. **Restart.** Close the app, reopen it, and check that the query tab, settings and the connection are still there
   and that the port was reused. Close it and confirm no backend process is left:
   - Windows: Task Manager, `python.exe` with `desktop_backend.py`
   - macOS and Linux: `ps aux | grep desktop_backend`
7. **Forced termination.** Reopen the app and kill the host: Task Manager › End task, `kill -9 <pid>` of
   `endless-control-mac` or `endless-control`. The backend process must exit within a few seconds, and the port must
   be free.
8. **Second launch.** With the app open, launch it again. The running window must come forward, and no second
   backend may start.

On Windows, steps 2 to 7 (except the visual checks) are automated by `scripts/release_acceptance_windows.py`.

## For the pull request

- **Automated:** the backend launcher, per-user state and credential tests run on all three OSes in CI. The Windows
  host and desktop app tests run on Windows in CI. The web tests run as before.
- **Manual, done:** Windows 11 x64 on a developer machine (above).
- **Awaiting verification:** a clean Windows install; macOS, both architectures; Ubuntu 24.04 / Debian 13. The macOS
  and Linux hosts' code has not been compiled in this branch, and their lock files have not been generated
  (`pwsh ./build.ps1 -Target Lock` on each platform).
