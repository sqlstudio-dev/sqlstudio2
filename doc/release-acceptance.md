# Release acceptance

The checks a release must pass on each platform before it ships, and the results recorded so far. Building and the
automated tests are described in [packaging.md](packaging.md).

## Status

| Platform | Artifact | Automated checks | Installed and launched | Result |
| --- | --- | --- | --- | --- |
| Windows 11 Pro 10.0.26300, x64 | `SQLStudio2-2.0.0-windows-x64.msi` (sha256 `b702d634…61fa69`) | passed | developer machine, **not a clean install** | passed, 2026-12-15 |
| Windows 10/11, x64, clean | same | — | not yet | **awaiting verification** |
| macOS 13+, arm64 and x64 | `SQLStudio2-2.0.0-macos-<arch>.dmg` | awaiting runner results (arm64 only in CI) | not yet | **awaiting verification** |
| Ubuntu 24.04.4 under WSL 2 (WSLg), x64 | `sqlstudio2_2.0.0_amd64.deb` (sha256 `4a6d0f85…67c37a`) | passed | WSL on the developer machine, **not a clean install or a desktop session** | passed, 2026-12-15 |
| Ubuntu 24.04 / Debian 13 desktop, x64, clean | same | — | not yet | **awaiting verification** |

## Automated results (Windows, 2026-12-15, commit `4fe867c` plus the working tree)

| Check | Result |
| --- | --- |
| `pwsh ./build.ps1 -Target Package -AcceptWixEula` | MSI built; the package smoke test passed on the staged files |
| Package smoke test against the installed copy in `C:\Program Files\SQLStudio2` | passed |
| Backend tests (`backend/tests`) | launcher, credential, per-user state and migration tests passed. 17 modules did not import because this `backend/.venv` lacked the development requirements; with them (`httpx2`), all 318 tests pass (21 skipped: opt-in live databases, signed-in assistant profiles and POSIX-only tests) |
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

## Automated results (Linux, WSL, 2026-12-15, commit `7d0aa95` plus the working tree)

| Check | Result |
| --- | --- |
| `pwsh ./build.ps1 -Target Lock` | `backend/packaging/linux-x64.lock.txt` generated (58 packages, CPython 3.14.10) |
| `pwsh ./build.ps1 -Target Package` | .deb built with no compiler warnings; the package smoke test passed on the staged files |
| Linux host tests (`meson test`) | passed |
| Backend tests (`backend/tests`) | all 318 pass (19 skipped: opt-in live databases and signed-in assistant profiles), the launcher tests also with ports 8000 and 8001 in TIME_WAIT |

## Manual results: Linux, WSL

Ubuntu 24.04.4 LTS under WSL 2 (kernel 6.6.87.2), WSLg, session locale `C.UTF-8`. Installed with
`sudo apt install ./sqlstudio2_2.0.0_amd64.deb`, then checked with `scripts/release_acceptance_linux.py`. That script
opens the desktop entry with `gio launch`, as an application launcher does, from outside the repository. It reads the
page through WebKitGTK's remote inspector. It runs the host on XWayland, so it can close the window with
`WM_DELETE_WINDOW` like the close button does. The first run in this session found that the app never started in the
`C` locale (below); the results are from the fixed build.

| Check | Result |
| --- | --- |
| Default port 8000 held by another program | the backend used 8001 and saved it to `~/.config/sqlstudio2/config.json` |
| Page address | `sqlstudio://app/index.html` |
| Real query through the packaged page (DuckDB fixture: create a table, `select answer`) | returned 42 |
| API call without the launch credential | 401 |
| Second launch while running | no second host or backend; the running app kept its backend |
| Restart | reused port 8001; page storage and the connection with its table were still there; the React UI listed the connection |
| Normal close (`WM_DELETE_WINDOW`) | host and backend exited, port released |
| Forced termination of the host (`SIGKILL`) | backend exited, port released |

Connector drivers, from the installed app: clickhouse, databricks, duckdb, influxdb, mariadb, mysql, oracle,
postgresql, questdb, redis, snowflake, sqlite, sqlserver and timescaledb are available. Access is unavailable, as
documented outside Windows. H2 is unavailable as documented: it needs a JVM and `H2_JAR`. Live database tests were not
run.

Found and fixed during this run:

- **The app never started in the `C` locale.** WebKitGTK passed the process locale to the page as
  `navigator.language = "C"`. uPlot calls `new Intl.NumberFormat(navigator.language)` while the bundle loads, which
  throws `RangeError: invalid language tag: C`, so React never rendered and only the static splash showed. The host
  now gives WebKit BCP 47 tags from the user's locale settings, and `en-US` when there are none
  (`hosts/linux/languages.c`, with unit tests).
- **Port checks and TIME_WAIT.** On Linux, a test helper that binds without `SO_REUSEADDR` sees a port as busy for a
  minute after the backend's connections close, while the backend (which sets it) binds the port. The launcher tests'
  helpers now match the backend.

The run also showed that WebKitGTK keeps page storage in `~/.local/share/endless-control`, named after the executable.
That name did not change, so page storage of earlier builds is kept on Linux.

## Automated installer checks

Release CI verifies each installer digest and installs the final package on a fresh runner. It runs the
scripts below with the installed Python and uploads the install and acceptance logs as `acceptance-<runner>`.
For a local run after installation, close SQLStudio2 and leave port 8000 free for the script to occupy.

| Platform | Command from the repository root |
| --- | --- |
| Windows (PowerShell) | `& "$env:ProgramFiles/SQLStudio2/runtime/python.exe" scripts/release_acceptance_windows.py` |
| macOS | `/Applications/SQLStudio2.app/Contents/Resources/runtime/bin/python3 scripts/release_acceptance_macos.py /Applications/SQLStudio2.app` |
| Linux | `/opt/sqlstudio2/runtime/bin/python3 scripts/release_acceptance_linux.py` |

The Windows script needs an **elevated** PowerShell. To open DevTools on port 9339 through the Start menu shortcut it
temporarily applies several mechanisms and undoes each on exit, also after a failure: the user environment variable
`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` in `HKCU\Environment` (followed by a `WM_SETTINGCHANGE` broadcast so Explorer
rereads it; a failed broadcast is logged), and the WebView2 `AdditionalBrowserArguments` policy under both `HKCU` and
`HKLM`, set for `WindowsHost.exe` and, to test whether WebView2 matches it, for the app's AppUserModelID
`com.endlesscontrol.desktop`. If `HKLM` is not writable the script logs that and continues; any other registry failure,
including one while undoing a change, stops the run. For every launch it logs which mechanisms were applied and, for the
`msedgewebview2.exe` processes started by the installed `WindowsHost.exe`, how many there are and whether they got the
`--remote-debugging-port=9339` argument (counts only; it says so when the process lookup failed or no process exists).

If the script is killed hard, remove what it left behind from an elevated PowerShell. Query first and note the prior
values: a value may be removed only if it equals the test's argument, and a key only if it is empty afterwards (these
keys may belong to your organization's policy).

```powershell
$flag = '--remote-debugging-port=9339'
$policy = 'Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'
# Value of this test's flag only; anything else is not ours and stays.
foreach ($target in @(@('HKCU:\Environment', 'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'),
                      @("HKCU:\$policy", 'WindowsHost.exe'), @("HKCU:\$policy", 'com.endlesscontrol.desktop'),
                      @("HKLM:\$policy", 'WindowsHost.exe'), @("HKLM:\$policy", 'com.endlesscontrol.desktop'))) {
    $path, $name = $target
    $current = (Get-ItemProperty -Path $path -Name $name -ErrorAction SilentlyContinue).$name
    if ($null -eq $current) { "${path} ${name}: absent"; continue }
    if ($current -eq $flag) { Remove-ItemProperty -Path $path -Name $name; "${path} ${name}: removed" }
    else { "${path} ${name}: left alone, it holds another value" }
}
# Keys the script may have created: remove only if no value and no subkey is left (Remove-Item without -Recurse
# asks before deleting a key that has subkeys).
foreach ($path in @("HKCU:\$policy", "HKLM:\$policy")) {
    if ((Test-Path $path) -and -not (Get-Item $path).ValueCount -and -not (Get-ChildItem $path)) { Remove-Item $path }
}
```

Sign out and in (or restart Explorer) afterwards so processes started from it drop the variable.

Linux CI uses Xvfb and a D-Bus session with the packaged AppArmor profile and WebKitGTK sandbox enabled.
On macOS the first launch uses `open` with a temporary copy of the
packaged page to run the DuckDB query using the page's private credential. The second launch uses the original
bundle. The script checks the saved fallback port, normal quit and forced termination. Check the visible UI,
focus, and behavior on clean target desktops manually.

## Procedure

Run on a clean machine or VM, as a user without administrator rights except for installing. Record the OS, the
architecture, the artifact and its SHA-256, and each result in the tables above.

1. **Verify and install the artifact.** Compare the SHA-256 with the `.sha256` file.
   - Windows: open the MSI.
   - macOS: open the .dmg and drag `SQLStudio2.app` to Applications. For a trusted ad hoc build, macOS may
     require approval in System Settings › Privacy & Security.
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

On Windows, steps 2 to 8 (except the visual checks and bringing the window forward) are automated by
`scripts/release_acceptance_windows.py`. On Linux, `scripts/release_acceptance_linux.py` does the same, including the
second launch. It needs an X11 or XWayland display (`DISPLAY`), and on Wayland it runs the host on XWayland.

## For the pull request

- **Automated:** the backend launcher, per-user state and credential tests run on all three OSes in CI. The Windows
  host and desktop app tests run on Windows in CI. The web tests run as before.
  The Linux host builds and runs its unit tests in CI.
- **Manual, done:** Windows 11 x64 on a developer machine; Ubuntu 24.04 x64 under WSL 2 (above).
- **Awaiting verification:** a clean Windows install; macOS, both architectures; a clean Ubuntu 24.04 / Debian 13
  desktop. The Release workflow covers Apple silicon only.
