/*
 * Copyright (c) 2026 dev4fun. All rights reserved.
 *
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License, version 2.0,
 * as published by the Free Software Foundation.
 *
 * This program is designed to work with certain software (including
 * but not limited to OpenSSL) that is licensed under separate terms, as
 * designated in a particular file or component or in included license
 * documentation.  The authors of MySQL hereby grant you an additional
 * permission to link the program and your derivative works with the
 * separately licensed software that they have either included with
 * the program or referenced in the documentation.
 * This program is distributed in the hope that it will be useful,  but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
 * the GNU General Public License, version 2.0, for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program; if not, write to the Free Software Foundation, Inc.,
 * 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA
 */

using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Reflection;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Windows.Automation;

/// <summary>
/// The desktop app end to end: the real WindowsHost.exe, started from a read-only install folder whose path has spaces,
/// with the installed layout (web/dist and backend/ beside the host). Every launch gets temporary per-user folders
/// (APPDATA and LOCALAPPDATA). The page is inspected through WebView2's DevTools port, as a user's page runs it; the
/// native window through UI Automation. The backend runs on the repository's virtual environment.
///
/// Set ENDLESS_SKIP_DESKTOP_TESTS=1 to skip them where no interactive desktop or WebView2 runtime is available.
/// </summary>
internal static partial class DesktopTests
{
    private const string PackagedPage = "https://appassets.example/";
    private static readonly TimeSpan LaunchTimeout = TimeSpan.FromSeconds(90);

    internal static async Task Run(Action<bool, string> check)
    {
        if (Environment.GetEnvironmentVariable("ENDLESS_SKIP_DESKTOP_TESTS") == "1")
        {
            Console.WriteLine("SKIP: desktop tests (ENDLESS_SKIP_DESKTOP_TESTS=1).");
            return;
        }
        var root = Path.Combine(Path.GetTempPath(), "endless desktop tests " + Guid.NewGuid().ToString("N")[..8]);
        var install = Path.Combine(root, "Program Files", "SQLStudio2 test");
        try
        {
            CreateInstall(install);
            DenyWrites(install);
            check(!CanWrite(install), "The install folder is read-only for the user running the app.");

            var user = new Profile(Path.Combine(root, "users", "first user"));
            var port = await Timed("first launch", () => FirstLaunch(check, install, user));
            if (port is null) return;
            await Timed("restart on the saved port", () => RestartReusesTheSavedPort(check, install, user, port.Value));
            await Timed("restart after fallback, second launch, killed host",
                () => RestartAfterFallbackKeepsEditorState(check, install, user, port.Value));
            await Timed("start-up failure", () => StartupFailureIsShownInTheWindow(check, install, new Profile(Path.Combine(root, "users", "failing user"))));
            await Timed("read-only config", () => ReadOnlyConfigLeavesTheAppUsable(check, install, new Profile(Path.Combine(root, "users", "read only user"))));
            await Timed("page storage of earlier builds", () => EarlierProfileKeepsPageStorage(check, install, new Profile(Path.Combine(root, "users", "upgrading user"))));
        }
        finally
        {
            AllowWrites(install);
            try { if (Directory.Exists(root)) Directory.Delete(root, recursive: true); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { /* WebView2 may still hold a file; it is in %TEMP%. */ }
        }
    }

    private static async Task<T> Timed<T>(string scenario, Func<Task<T>> run)
    {
        var watch = Stopwatch.StartNew();
        try { return await run(); }
        finally { Console.WriteLine($"  desktop: {scenario} ({watch.Elapsed.TotalSeconds:0.0} s)"); }
    }

    private static Task Timed(string scenario, Func<Task> run) => Timed(scenario, async () => { await run(); return true; });

    // --- scenarios ---

    /// <summary>No config.json: the backend starts on 8000 when that is free, the page loads and works, the port is
    /// recorded; connector discovery, a DuckDB query, the assistant helper and per-user writes all work from the
    /// read-only install. Closing the window ends the backend.</summary>
    private static async Task<int?> FirstLaunch(Action<bool, string> check, string install, Profile user)
    {
        var defaultFree = BackendTests.CanBind(8000) && BackendTests.CanBind(8000, IPAddress.Any);
        using var app = await App.Launch(install, user);
        var page = await app.WaitForPage(check, "first launch");
        if (page is null) return null;

        var desktop = await page.Json("JSON.stringify({ apiUrl: window.__ENDLESS_DESKTOP__.apiUrl, frozen: Object.isFrozen(window.__ENDLESS_DESKTOP__), " +
                                      "writable: Object.getOwnPropertyDescriptor(window, '__ENDLESS_DESKTOP__').writable })");
        var port = new Uri(desktop["apiUrl"]!.GetValue<string>()).Port;
        check(defaultFree ? port == 8000 : port > 8000, $"First launch uses port 8000 when it is free (free: {defaultFree}, used: {port}).");
        check(desktop["frozen"]!.GetValue<bool>() && !desktop["writable"]!.GetValue<bool>(), "The page's backend configuration is read-only.");
        check(user.SavedPort() == port, "The port is recorded in config.json.");

        var own = await page.Json(OwnRequestsScript, TimeSpan.FromSeconds(30));
        check(own["count"]!.GetValue<int>() > 0 && own["failed"]!.AsArray().Count == 0,
            $"The packaged UI's own API requests succeed: {own.ToJsonString()}");

        var api = await page.Json(ApiScript(user.FixtureDatabase));
        check(api["withoutCredential"]!.GetValue<int>() == 401, "A request without the launch credential is refused.");
        check(api["wrongCredential"]!.GetValue<int>() == 401, "A request with another credential is refused.");
        check(api["plugins"]!.AsArray().Any(plugin => plugin!.GetValue<string>() == "duckdb"), "Connectors are discovered from the read-only install.");
        check(api["answer"]!.GetValue<string>().Contains("42"), "SQL runs: a DuckDB query returns 42. " + api["answer"]);
        check(api["models"]!.GetValue<int>() == 200 && api["migrations"]!.GetValue<int>() == 200, "Modeling and migrations reach the backend.");
        check(File.Exists(Path.Combine(user.Roaming, "connection.json")), "Connections are written to the per-user folder.");

        var assistant = await page.Text(AssistantScript, TimeSpan.FromSeconds(30));
        check(assistant.Contains("\"events\""), "The assistant helper runs from the read-only install: " + Truncate(assistant));

        await page.Text("localStorage.setItem('endless.e2e.marker', 'kept across ports'); 'ok'");
        await app.Close(check, "first launch", port);
        return port;
    }

    private static async Task RestartReusesTheSavedPort(Action<bool, string> check, string install, Profile user, int saved)
    {
        if (!BackendTests.CanBind(saved))
        {
            Console.WriteLine($"SKIP: restart on the saved port; port {saved} was taken meanwhile.");
            return;
        }
        using var app = await App.Launch(install, user);
        var page = await app.WaitForPage(check, "restart");
        if (page is null) return;
        check(await page.ApiPort() == saved, $"A restart reuses the saved port {saved}.");
        await app.Close(check, "restart", saved);
    }

    /// <summary>The saved port is taken by a service that answers /api/health and the next by another listener: the app
    /// moves on, the unrelated services keep working, the page's storage is still there, settings in config.json are
    /// kept. A second launch hands over to the running app, and killing the host ends its backend.</summary>
    private static async Task RestartAfterFallbackKeepsEditorState(Action<bool, string> check, string install, Profile user, int saved)
    {
        user.WriteConfig($"{{\"backend\":{{\"port\":{saved},\"other\":\"kept\"}},\"editor\":{{\"fontSize\":14}}}}");
        using var impostor = HealthImpostor.Start(saved);
        if (impostor is null)
        {
            Console.WriteLine($"SKIP: restart after fallback; port {saved} was taken meanwhile.");
            return;
        }
        using var listener = TryListen(saved + 1);

        using var app = await App.Launch(install, user);
        var page = await app.WaitForPage(check, "restart after fallback");
        if (page is null) return;
        var port = await page.ApiPort();
        check(port > saved + (listener is null ? 0 : 1), $"The app skips the occupied ports {saved} and {saved + 1} (uses {port}).");
        check(await impostor.Answers(), "The service answering /api/health keeps its port and its answers.");
        check(listener is null || BackendTests.CanConnect(saved + 1), "The other listener stays usable.");
        var api = await page.Json(ApiScript(user.FixtureDatabase));
        check(api["answer"]!.GetValue<string>().Contains("42") && api["models"]!.GetValue<int>() == 200 && api["migrations"]!.GetValue<int>() == 200,
            "SQL, modeling and migrations reach the backend on its new port.");
        check(await page.Text("localStorage.getItem('endless.e2e.marker')") == "kept across ports", "The page's storage survives the port change.");
        var config = JsonNode.Parse(File.ReadAllText(user.Config))!;
        check(config["backend"]?["port"]?.GetValue<int>() == port && config["backend"]?["other"]?.GetValue<string>() == "kept" &&
              config["editor"]?["fontSize"]?.GetValue<int>() == 14, "The new port is saved and unrelated settings are kept: " + config.ToJsonString());

        // Second launch: it hands over to this one and exits, without starting a backend.
        var backends = user.BackendProcessIds().Count;
        using (var second = await App.Launch(install, user, waitForWindow: false))
        {
            check(second.Process.WaitForExit(TimeSpan.FromSeconds(30)) && second.Process.ExitCode == 0, "A second launch exits after handing over.");
        }
        check(user.BackendProcessIds().Count == backends, "A second launch starts no second backend.");
        check(await page.ApiPort() == port && (await page.Json(ApiScript(user.FixtureDatabase)))["models"]!.GetValue<int>() == 200,
            "The running app keeps working after a second launch.");

        // Forced termination: the job object and the lifeline end the backend.
        var running = user.BackendProcessIds();
        app.Process.Kill(entireProcessTree: false);
        app.Process.WaitForExit();
        check(await BackendTests.WaitUntil(() => BackendTests.CanBind(port) && !running.Any(IsRunning), TimeSpan.FromSeconds(20)),
            "Killing the host ends its backend and releases the port.");
    }

    private static async Task StartupFailureIsShownInTheWindow(Action<bool, string> check, string install, Profile user)
    {
        using var held = TryListen(65535);
        if (held is null)
        {
            Console.WriteLine("SKIP: start-up failure; port 65535 is in use on this computer.");
            return;
        }
        user.WriteConfig("{\"backend\":{\"port\":65535},\"kept\":true}");
        var before = File.ReadAllBytes(user.Config);
        using var app = await App.Launch(install, user);
        check(await app.WaitForText("SQLStudio2 could not start"), "The window shows that start-up failed.");
        check(await app.WaitForText("Every port from 65535 to 65535", partial: true), "The window says why.");
        check(!app.Process.HasExited, "The window stays open with the error.");
        check(File.ReadAllBytes(user.Config).SequenceEqual(before), "A failed start keeps the saved port.");
        check(user.BackendProcessIds().Count == 0, "A failed start leaves no backend process.");
        await app.Close(check, "start-up failure", null);
    }

    private static async Task ReadOnlyConfigLeavesTheAppUsable(Action<bool, string> check, string install, Profile user)
    {
        var saved = BackendTests.FreePorts(1);
        using var held = BackendTests.Listen(saved);
        user.WriteConfig($"{{\"backend\":{{\"port\":{saved}}},\"kept\":true}}");
        var before = File.ReadAllBytes(user.Config);
        File.SetAttributes(user.Config, FileAttributes.ReadOnly);
        try
        {
            using var app = await App.Launch(install, user);
            var page = await app.WaitForPage(check, "read-only config");
            if (page is null) return;
            var port = await page.ApiPort();
            check(port != saved, "The app starts on another port.");
            check(await app.WaitForText("could not remember that port", partial: true), "The window reports that the port was not saved.");
            var api = await page.Json(ApiScript(user.FixtureDatabase));
            check(api["answer"]!.GetValue<string>().Contains("42"), "The app stays usable when config.json cannot be written.");
            check(File.ReadAllBytes(user.Config).SequenceEqual(before), "The read-only config.json is unchanged.");
            await app.Close(check, "read-only config", port);
        }
        finally { File.SetAttributes(user.Config, FileAttributes.Normal); }
    }

    /// <summary>An upgrade from builds that kept the WebView2 profile in %LOCALAPPDATA%\EndlessControl: the page's storage
    /// comes along into %LOCALAPPDATA%\SQLStudio2, and the earlier profile is left as it was.</summary>
    private static async Task EarlierProfileKeepsPageStorage(Action<bool, string> check, string install, Profile user)
    {
        using (var app = await App.Launch(install, user))
        {
            var page = await app.WaitForPage(check, "page storage of earlier builds");
            if (page is null) return;
            await page.Text("localStorage.setItem('endless.e2e.earlier', 'from an earlier build'), 'set'");
            await app.Close(check, "page storage of earlier builds", await page.ApiPort());
        }
        var current = Path.Combine(user.LocalAppData, "SQLStudio2");
        var previous = Path.Combine(user.LocalAppData, "EndlessControl");
        // WebView2's browser processes let go of the profile shortly after the host exits.
        var moved = await BackendTests.WaitUntil(() =>
        {
            try { Directory.Move(current, previous); return true; }
            catch (IOException) { return false; }
            catch (UnauthorizedAccessException) { return false; }
        }, TimeSpan.FromSeconds(20));
        check(moved, "The profile can be moved once the app is closed.");
        if (!moved) return;

        using (var app = await App.Launch(install, user))
        {
            var page = await app.WaitForPage(check, "page storage of earlier builds, after the upgrade");
            if (page is null) return;
            check(await page.Text("localStorage.getItem('endless.e2e.earlier')") == "from an earlier build",
                "Page storage of earlier builds is kept after the upgrade.");
            check(Directory.Exists(Path.Combine(current, "WebView2")), @"The profile now lives in %LOCALAPPDATA%\SQLStudio2.");
            await app.Close(check, "page storage of earlier builds, after the upgrade", await page.ApiPort());
        }
        check(Directory.Exists(Path.Combine(previous, "WebView2", "EBWebView")), "The earlier profile is left in place.");
    }

    // --- page scripts ---

    /// <summary>The API requests the page made by itself, by status.</summary>
    private const string OwnRequestsScript = """
        (async () => {
          const api = window.__ENDLESS_DESKTOP__.apiUrl;
          for (let attempt = 0; attempt < 100; attempt++) {
            const own = performance.getEntriesByType('resource').filter((entry) => entry.name.startsWith(api + '/api/'));
            if (own.length > 0) {
              await new Promise((resolve) => setTimeout(resolve, 500));
              const all = performance.getEntriesByType('resource').filter((entry) => entry.name.startsWith(api + '/api/'));
              return JSON.stringify({ count: all.length,
                failed: all.filter((entry) => entry.responseStatus !== 200).map((entry) => entry.name + ' ' + entry.responseStatus) });
            }
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          return JSON.stringify({ count: 0, failed: [] });
        })()
        """;

    private static string ApiScript(string database) => """
        (async () => {
          const d = window.__ENDLESS_DESKTOP__;
          const headers = { 'Content-Type': 'application/json', 'X-Endless-Credential': d.credential };
          const call = async (method, path, body) => {
            const response = await fetch(d.apiUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
            return { status: response.status, body: await response.json().catch(() => null) };
          };
          const withoutCredential = (await fetch(d.apiUrl + '/api/health')).status;
          const wrongCredential = (await fetch(d.apiUrl + '/api/health', { headers: { 'X-Endless-Credential': 'x'.repeat(43) } })).status;
          const plugins = (await call('GET', '/api/plugins')).body.map((plugin) => plugin.id ?? plugin.type ?? plugin.name);
          const connection = (await call('POST', '/api/connections',
            { name: 'Desktop test', type: 'duckdb', host: 'localhost', port: 0, database: DATABASE })).body;
          const session = (await call('POST', '/api/sessions', { connectionId: connection.id })).body;
          const result = await call('POST', '/api/sessions/' + session.sessionId + '/execute', { sql: 'select 40 + 2 as answer' });
          await call('DELETE', '/api/sessions/' + session.sessionId);
          await call('DELETE', '/api/connections/' + connection.id);
          return JSON.stringify({ withoutCredential, wrongCredential, plugins, answer: JSON.stringify(result.body),
            models: (await call('GET', '/api/models')).status, migrations: (await call('GET', '/api/migrations')).status });
        })()
        """.Replace("DATABASE", JsonSerializer.Serialize(database));

    /// <summary>One request to the assistant helper through the host bridge, answered by its test provider.</summary>
    private const string AssistantScript = """
        new Promise((resolve) => {
          const channel = 'endless.assistant:';
          const listener = (event) => {
            if (typeof event.data === 'string' && event.data.startsWith(channel) && event.data.includes('"desktop-test"')) {
              window.chrome.webview.removeEventListener('message', listener);
              resolve(event.data.slice(channel.length));
            }
          };
          window.chrome.webview.addEventListener('message', listener);
          window.chrome.webview.postMessage(channel + JSON.stringify({ id: 'desktop-test', op: 'open',
            args: { provider: 'fixture', target: { kind: 'model', workspace: 'tab', document: 'model' } } }));
          setTimeout(() => resolve('no answer'), 25000);
        })
        """;

    // --- the installed app ---

    /// <summary>The installed layout: the host's build output (with web/dist) and backend/ beside it.</summary>
    private static void CreateInstall(string install)
    {
        var output = typeof(DesktopTests).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>().Single(item => item.Key == "HostOutput").Value!;
        if (!File.Exists(Path.Combine(output, "WindowsHost.exe")) || !File.Exists(Path.Combine(output, "web", "dist", "index.html")))
            throw new InvalidOperationException($"Build the host and the React app first: {output} has no WindowsHost.exe or web/dist.");
        CopyTree(output, install, _ => true);
        var backend = Path.Combine(BackendTests.Repository, "backend");
        static bool Code(string path) => !path.Contains("__pycache__") && !path.EndsWith(".pyc", StringComparison.Ordinal);
        CopyTree(Path.Combine(backend, "app"), Path.Combine(install, "backend", "app"), Code);
        CopyTree(Path.Combine(backend, "plugins"), Path.Combine(install, "backend", "plugins"), Code);
        foreach (var file in Directory.GetFiles(backend, "assistant_*").Append(Path.Combine(backend, "desktop_backend.py")))
            File.Copy(file, Path.Combine(install, "backend", Path.GetFileName(file)), overwrite: true);
    }

    private static void CopyTree(string source, string destination, Func<string, bool> include)
    {
        foreach (var file in Directory.EnumerateFiles(source, "*", SearchOption.AllDirectories).Where(include))
        {
            var target = Path.Combine(destination, Path.GetRelativePath(source, file));
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Copy(file, target, overwrite: true);
        }
    }

    /// <summary>
    /// Like an install under Program Files: the user running the app may not change it. icacls applies the deny to every
    /// file and folder below (setting the ACL through .NET would not propagate to existing ones). The specific write
    /// rights and "delete child" are denied: generic W includes SYNCHRONIZE, and an explicit DELETE deny stops Python
    /// from opening files, both unlike a real install that simply grants read and execute.
    /// </summary>
    private static void DenyWrites(string install) => Icacls(install, "/deny", $"*{CurrentUser}:(OI)(CI)(WD,AD,WEA,WA,DC)");

    private static void AllowWrites(string install)
    {
        if (Directory.Exists(install)) Icacls(install, "/remove:d", $"*{CurrentUser}");
    }

    private static string CurrentUser => WindowsIdentity.GetCurrent().User!.Value;

    private static void Icacls(params string[] arguments)
    {
        var info = new ProcessStartInfo("icacls") { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
        foreach (var argument in arguments) info.ArgumentList.Add(argument);
        using var process = Process.Start(info)!;
        var output = process.StandardOutput.ReadToEnd() + process.StandardError.ReadToEnd();
        process.WaitForExit();
        if (process.ExitCode != 0) throw new InvalidOperationException($"icacls {string.Join(' ', arguments)} failed: {output}");
    }

    private static bool CanWrite(string folder)
    {
        try
        {
            var probe = Path.Combine(folder, "write probe.txt");
            File.WriteAllText(probe, "");
            File.Delete(probe);
            return true;
        }
        catch (UnauthorizedAccessException) { return false; }
    }

    private static bool IsRunning(int processId)
    {
        try
        {
            using var process = Process.GetProcessById(processId);
            return !process.HasExited;
        }
        catch (ArgumentException) { return false; }
    }

    private static Socket? TryListen(int port)
    {
        try { return BackendTests.Listen(port); }
        catch (SocketException) { return null; }
    }

    private static string Truncate(string text) => text.Length <= 300 ? text : text[..300] + "…";

    /// <summary>A user's folders: APPDATA (workspace.json, config.json, the backend's data) and LOCALAPPDATA (WebView2).</summary>
    private sealed partial class Profile(string folder)
    {
        internal string AppData { get; } = Path.Combine(folder, "Roaming");
        internal string LocalAppData { get; } = Path.Combine(folder, "Local");
        internal string Roaming => Path.Combine(AppData, "SQLStudio2");
        internal string Config => Path.Combine(Roaming, "config.json");
        internal string FixtureDatabase => Path.Combine(folder, "fixture database.duckdb");

        internal int? SavedPort()
        {
            try { return JsonNode.Parse(File.ReadAllText(Config))?["backend"]?["port"]?.GetValue<int>(); }
            catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException) { return null; }
        }

        internal void WriteConfig(string json)
        {
            Directory.CreateDirectory(Roaming);
            File.WriteAllText(Config, json);
        }

        private string Log()
        {
            var log = Path.Combine(Roaming, "logs", "backend.log");
            if (!File.Exists(log)) return "";
            using var stream = new FileStream(log, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            return new StreamReader(stream).ReadToEnd();
        }

        internal string LogTail() => string.Join('\n', Log().Split('\n').TakeLast(15));

        /// <summary>Backend processes this user's launches started (Uvicorn logs each one) that still run.</summary>
        internal List<int> BackendProcessIds() =>
            [.. StartedProcess().Matches(Log()).Select(match => int.Parse(match.Groups[1].Value)).Distinct().Where(IsRunning)];

        [GeneratedRegex(@"Started server process \[(\d+)\]")]
        private static partial Regex StartedProcess();
    }

    /// <summary>One run of the installed host.</summary>
    private sealed class App : IDisposable
    {
        private readonly Profile _user;
        private readonly string _portFile;

        private App(Process process, Profile user)
        {
            Process = process;
            _user = user;
            _portFile = Path.Combine(user.LocalAppData, "SQLStudio2", "WebView2", "EBWebView", "DevToolsActivePort");
        }

        internal Process Process { get; }

        internal static async Task<App> Launch(string install, Profile user, bool waitForWindow = true)
        {
            // Let WebView2 bind its own port before we probe it, avoiding races with other listeners.
            var info = new ProcessStartInfo(Path.Combine(install, "WindowsHost.exe")) { UseShellExecute = false, WorkingDirectory = Path.GetTempPath() };
            foreach (var variable in new[] { "ENDLESS_CONTROL_WEB_URL", "ENDLESS_BACKEND_DIR", "ENDLESS_DATA_DIR", "ENDLESS_CONNECTIONS_FILE",
                                             "ENDLESS_MODELING_FILE", "ENDLESS_MIGRATIONS_DIR", "WEBVIEW2_USER_DATA_FOLDER", "ENDLESS_BACKEND_READY_TIMEOUT" })
                info.Environment.Remove(variable);
            info.Environment["APPDATA"] = user.AppData;
            info.Environment["LOCALAPPDATA"] = user.LocalAppData;
            info.Environment["ENDLESS_ASSISTANT_PYTHON"] = BackendTests.Python;
            info.Environment["ENDLESS_ASSISTANT_TEST_PROVIDER"] = "1";
            info.Environment["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = "--remote-debugging-port=0";
            Directory.CreateDirectory(user.AppData);
            Directory.CreateDirectory(user.LocalAppData);
            var app = new App(Process.Start(info)!, user);
            if (waitForWindow) await BackendTests.WaitUntil(() => { app.Process.Refresh(); return app.Process.MainWindowHandle != 0 || app.Process.HasExited; }, LaunchTimeout);
            return app;
        }

        /// <summary>The packaged page, once the host gave it its backend configuration.</summary>
        internal async Task<Page?> WaitForPage(Action<bool, string> check, string scenario)
        {
            using var http = new HttpClient(new HttpClientHandler { UseProxy = false }) { Timeout = TimeSpan.FromSeconds(5) };
            var watch = Stopwatch.StartNew();
            // What the last attempt saw, for the failure message.
            string seen = "nothing: the DevTools port never answered";
            string stage = "waiting for DevToolsActivePort";
            while (watch.Elapsed < LaunchTimeout && !Process.HasExited)
            {
                try
                {
                    stage = "reading DevToolsActivePort";
                    // The file may be incomplete or still contain the last launch's port during startup.
                    if (!int.TryParse(File.ReadLines(_portFile).FirstOrDefault(), out var port) || port is < 1 or > 65535)
                        throw new InvalidDataException("Waiting for WebView2 to publish its DevTools port.");
                    stage = $"listing DevTools targets on port {port}";
                    var listing = await http.GetStringAsync($"http://127.0.0.1:{port}/json/list");
                    var pages = JsonNode.Parse(listing)!.AsArray();
                    seen = $"{pages.Count} targets, no packaged page";
                    var target = pages.FirstOrDefault(page => page?["type"]?.GetValue<string>() == "page" &&
                                                             page["url"]!.GetValue<string>().StartsWith(PackagedPage, StringComparison.Ordinal));
                    if (target is not null)
                    {
                        stage = "checking packaged page readiness";
                        seen = "packaged page found, waiting for desktop configuration and document load";
                        var page = new Page(target["webSocketDebuggerUrl"]!.GetValue<string>());
                        if (await page.Text("String(typeof window.__ENDLESS_DESKTOP__ === 'object' && document.readyState === 'complete')") == "true")
                            return page;
                    }
                }
                catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or WebSocketException or JsonException or IOException or InvalidDataException)
                {
                    seen = $"{stage}: {ex.GetType().Name}: {ex.Message}";
                }
                await Task.Delay(250);
            }
            check(false, $"{scenario}: the packaged page did not load (host exited: {Process.HasExited}). Last seen: {seen}\n" +
                         $"Backend log:\n{_user.LogTail()}");
            return null;
        }

        /// <summary>Waits until the native window shows an element with this text (UI Automation, as a screen reader reads it).</summary>
        internal async Task<bool> WaitForText(string text, bool partial = false) => await BackendTests.WaitUntil(() =>
        {
            Process.Refresh();
            if (Process.HasExited || Process.MainWindowHandle == 0) return false;
            try
            {
                // The host's own labels, not the page's text.
                var labels = new AndCondition(new PropertyCondition(AutomationElement.FrameworkIdProperty, "WinForm"),
                                              new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Text));
                return AutomationElement.FromHandle(Process.MainWindowHandle).FindAll(TreeScope.Descendants, labels).Cast<AutomationElement>()
                    .Any(element => partial ? element.Current.Name.Contains(text, StringComparison.Ordinal) : element.Current.Name == text);
            }
            catch (Exception ex) when (ex is ElementNotAvailableException or InvalidOperationException or System.Runtime.InteropServices.COMException)
            {
                return false; // the window changed while it was read; look again
            }
        }, LaunchTimeout);

        /// <summary>Closes the window as a user does; the backend must end and release its port.</summary>
        internal async Task Close(Action<bool, string> check, string scenario, int? port)
        {
            var backends = _user.BackendProcessIds();
            Process.Refresh();
            Process.CloseMainWindow();
            var exited = Process.WaitForExit(TimeSpan.FromSeconds(30));
            check(exited && Process.ExitCode == 0, $"{scenario}: the host exits when its window closes.");
            check(await BackendTests.WaitUntil(() => !backends.Any(IsRunning) && (port is null || BackendTests.CanBind(port.Value)), TimeSpan.FromSeconds(20)),
                $"{scenario}: closing the window ends the backend and releases its port.");
        }

        public void Dispose()
        {
            try { if (!Process.HasExited) Process.Kill(entireProcessTree: true); }
            catch (InvalidOperationException) { }
            Process.Dispose();
        }
    }

    /// <summary>The page, through the DevTools protocol: evaluates script as the page itself.</summary>
    private sealed class Page(string socketUrl)
    {
        internal async Task<string> Text(string expression, TimeSpan? timeout = null)
        {
            using var socket = new ClientWebSocket();
            socket.Options.Proxy = null;
            using var cancel = new CancellationTokenSource(timeout ?? TimeSpan.FromSeconds(60));
            await socket.ConnectAsync(new Uri(socketUrl), cancel.Token);
            var request = JsonSerializer.Serialize(new { id = 1, method = "Runtime.evaluate",
                @params = new { expression, awaitPromise = true, returnByValue = true } });
            await socket.SendAsync(Encoding.UTF8.GetBytes(request), WebSocketMessageType.Text, true, cancel.Token);
            var buffer = new byte[1 << 16];
            while (true)
            {
                using var message = new MemoryStream();
                WebSocketReceiveResult received;
                do
                {
                    received = await socket.ReceiveAsync(buffer, cancel.Token);
                    message.Write(buffer, 0, received.Count);
                } while (!received.EndOfMessage);
                var reply = JsonNode.Parse(message.ToArray())!;
                if (reply["id"]?.GetValue<int>() != 1) continue;
                var result = reply["result"]?["result"];
                if (reply["result"]?["exceptionDetails"] is { } failure) throw new InvalidOperationException("Page script failed: " + failure.ToJsonString());
                return result?["value"]?.ToString() ?? "";
            }
        }

        internal async Task<JsonNode> Json(string expression, TimeSpan? timeout = null) => JsonNode.Parse(await Text(expression, timeout))!;

        internal async Task<int> ApiPort() => new Uri(await Text("window.__ENDLESS_DESKTOP__.apiUrl")).Port;
    }

    /// <summary>An unrelated web service on a port: it answers every request like a healthy SQLStudio backend would.</summary>
    private sealed class HealthImpostor : IDisposable
    {
        private const string Body = "{\"status\":\"ok\",\"impostor\":\"yes!\"}";
        private static readonly string Answer =
            $"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {Body.Length}\r\nConnection: close\r\n\r\n{Body}";
        private readonly TcpListener _listener;
        private readonly CancellationTokenSource _stop = new();
        private readonly int _port;

        private HealthImpostor(TcpListener listener, int port)
        {
            _listener = listener;
            _port = port;
            _ = Serve();
        }

        internal static HealthImpostor? Start(int port)
        {
            var listener = new TcpListener(IPAddress.Loopback, port);
            try { listener.Start(); }
            catch (SocketException) { return null; }
            return new HealthImpostor(listener, port);
        }

        private async Task Serve()
        {
            while (!_stop.IsCancellationRequested)
            {
                try
                {
                    using var client = await _listener.AcceptTcpClientAsync(_stop.Token);
                    var stream = client.GetStream();
                    var request = new byte[4096];
                    _ = await stream.ReadAsync(request, _stop.Token);
                    await stream.WriteAsync(Encoding.ASCII.GetBytes(Answer), _stop.Token);
                }
                catch (Exception ex) when (ex is OperationCanceledException or SocketException or IOException or ObjectDisposedException) { }
            }
        }

        internal async Task<bool> Answers()
        {
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(5) };
            try { return (await http.GetStringAsync($"http://127.0.0.1:{_port}/api/health")).Contains("impostor"); }
            catch (HttpRequestException) { return false; }
        }

        public void Dispose()
        {
            _stop.Cancel();
            _listener.Stop();
        }
    }
}
