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

using EndlessControl.Windows;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text.Json.Nodes;

/// <summary>
/// The host's ownership of its backend child, with the real launcher (backend/desktop_backend.py) running a fixture
/// application (backend/tests/fixtures/desktop_app.py) on the repository's virtual environment.
/// </summary>
internal static class BackendTests
{
    internal const string HoldBackendMode = "--hold-backend";

    internal static readonly string Repository = FindRepository();
    internal static readonly string Python = Environment.GetEnvironmentVariable("ENDLESS_TEST_PYTHON") is { Length: > 0 } configured
        ? configured : Path.Combine(Repository, "backend", ".venv", "Scripts", "python.exe");

    internal static async Task Run(Action<bool, string> check)
    {
        if (!File.Exists(Python))
        {
            check(false, $"Backend tests need the backend's virtual environment at {Python} (or ENDLESS_TEST_PYTHON).");
            return;
        }
        var folder = Path.Combine(Path.GetTempPath(), "endless host backend " + Guid.NewGuid().ToString("N"));
        var previousData = Environment.GetEnvironmentVariable("ENDLESS_DATA_DIR");
        Environment.SetEnvironmentVariable("ENDLESS_DATA_DIR", Path.Combine(folder, "user data"));
        try
        {
            ReportParsing(check);
            await StartsOnTheFirstFreePortAndReleasesIt(check, folder);
            await StartupErrorsAreReported(check, folder);
            await ReadinessTimeoutEndsTheChild(check, folder);
            await HostTerminationEndsTheChild(check, folder);
            SecondLaunchHandsOver(check);
        }
        finally
        {
            Environment.SetEnvironmentVariable("ENDLESS_DATA_DIR", previousData);
            Environment.SetEnvironmentVariable("ENDLESS_FIXTURE_IMPORT_ERROR", null);
            Environment.SetEnvironmentVariable("ENDLESS_FIXTURE_IMPORT_DELAY", null);
            try { if (Directory.Exists(folder)) Directory.Delete(folder, recursive: true); }
            catch (IOException) { /* A log file still closing; the folder is in %TEMP%. */ }
        }
    }

    private static BackendLaunch Launch(string configPath) => new(Python, Path.Combine(Repository, "backend", "desktop_backend.py"), configPath,
        ["--app", "desktop_app:app", "--app-dir", Path.Combine(Repository, "backend", "tests", "fixtures")]);

    private static void ReportParsing(Action<bool, string> check)
    {
        var ready = BackendProcess.ParseReport("{\"event\":\"ready\",\"instance\":\"abc\",\"port\":8002,\"configError\":null}", "abc");
        check(ready.Port == 8002 && ready.ConfigError is null, "A ready report gives the port.");
        foreach (var line in new[] { "{\"event\":\"ready\",\"instance\":\"other\",\"port\":8002}", "{\"event\":\"ready\",\"port\":8002}",
                                     "{\"event\":\"ready\",\"instance\":\"abc\",\"port\":70000}", "not json", "[]" })
        {
            try
            {
                BackendProcess.ParseReport(line, "abc");
                check(false, "A report not from this launch is refused: " + line);
            }
            catch (BackendStartException ex) { check(ex.Reason == "protocol", "A refused report is a protocol error: " + line); }
        }
    }

    private static async Task StartsOnTheFirstFreePortAndReleasesIt(Action<bool, string> check, string folder)
    {
        var first = FreePorts(3);
        using var occupied = Listen(first);
        using var wildcard = Listen(first + 1, IPAddress.Any);
        var config = Path.Combine(folder, "first", "config.json");
        Directory.CreateDirectory(Path.GetDirectoryName(config)!);
        File.WriteAllText(config, $"{{\"backend\":{{\"port\":{first}}},\"editor\":{{\"kept\":true}}}}");

        var backend = await BackendProcess.StartAsync(Launch(config), TimeSpan.FromSeconds(60));
        try
        {
            check(backend.Port == first + 2, $"The backend skips occupied ports {first} and {first + 1} and binds {first + 2} (got {backend.Port}).");
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(10) };
            var health = new Uri(backend.BaseAddress, "api/health");
            using (var refused = await http.GetAsync(health))
                check(refused.StatusCode == HttpStatusCode.Unauthorized, "A request without the launch credential is refused.");
            http.DefaultRequestHeaders.Add("X-Endless-Credential", backend.Credential);
            var answer = JsonNode.Parse(await http.GetStringAsync(health))!;
            var script = backend.PageScript(new Uri("https://appassets.example/index.html"));
            check(script.Contains("location.host !== \"https://appassets.example\"") &&
                  script.Contains($"\"apiUrl\":\"http://127.0.0.1:{backend.Port}\"") && script.Contains(backend.Credential),
                "The page script gives the trusted origin only the running backend's address and credential.");
            check(answer["app"]?.GetValue<string>() == "fixture", "The backend's own application answers on its port.");
            var saved = JsonNode.Parse(File.ReadAllText(config))!;
            check(saved["backend"]?["port"]?.GetValue<int>() == first + 2 && saved["editor"]?["kept"]?.GetValue<bool>() == true,
                "The port is saved and unrelated settings are kept.");
            check(CanConnect(first) && CanConnect(first + 1), "The unrelated listeners stay usable.");
        }
        finally { backend.Dispose(); }
        check(await WaitUntil(() => CanBind(first + 2), TimeSpan.FromSeconds(10)), "Closing the backend releases its port.");
        check(backend.Exited.IsCompleted, "Closing the backend ends its process.");
    }

    private static async Task StartupErrorsAreReported(Action<bool, string> check, string folder)
    {
        var port = FreePorts(1);
        var config = Path.Combine(folder, "error", "config.json");
        Directory.CreateDirectory(Path.GetDirectoryName(config)!);
        File.WriteAllText(config, $"{{\"backend\":{{\"port\":{port}}}}}");
        Environment.SetEnvironmentVariable("ENDLESS_FIXTURE_IMPORT_ERROR", "1");
        try
        {
            await BackendProcess.StartAsync(Launch(config), TimeSpan.FromSeconds(60));
            check(false, "A backend that fails to load does not start.");
        }
        catch (BackendStartException ex)
        {
            check(ex.Reason == "startup_failed" && ex.Message.Contains("fixture import failure"), "The child's start-up error reaches the host: " + ex.Message);
            check(ex.LogPath is not null && File.Exists(ex.LogPath), "The error names the backend log.");
        }
        finally { Environment.SetEnvironmentVariable("ENDLESS_FIXTURE_IMPORT_ERROR", null); }
        check(File.ReadAllText(config).Contains($"\"port\":{port}"), "A failed start keeps the saved port.");

        var missing = Launch(config) with { Python = Path.Combine(folder, "no python here.exe") };
        try
        {
            await BackendProcess.StartAsync(missing, TimeSpan.FromSeconds(10));
            check(false, "A missing runtime is reported.");
        }
        catch (BackendStartException ex) { check(ex.Reason == "launch_failed", "A missing runtime is a launch failure."); }
    }

    private static async Task ReadinessTimeoutEndsTheChild(Action<bool, string> check, string folder)
    {
        var port = FreePorts(1);
        var config = Path.Combine(folder, "slow", "config.json");
        Directory.CreateDirectory(Path.GetDirectoryName(config)!);
        File.WriteAllText(config, $"{{\"backend\":{{\"port\":{port}}}}}");
        Environment.SetEnvironmentVariable("ENDLESS_FIXTURE_IMPORT_DELAY", "60");
        try
        {
            await BackendProcess.StartAsync(Launch(config), TimeSpan.FromSeconds(3));
            check(false, "A backend that never becomes ready does not start.");
        }
        catch (BackendStartException ex) { check(ex.Reason == "timeout", "Readiness is bounded: " + ex.Message); }
        finally { Environment.SetEnvironmentVariable("ENDLESS_FIXTURE_IMPORT_DELAY", null); }
        check(await WaitUntil(() => CanBind(port), TimeSpan.FromSeconds(10)), "A timed-out child is ended and its port released.");
        check(File.ReadAllText(config).Contains($"\"port\":{port}}}"), "A timed-out start keeps the saved port.");
    }

    /// <summary>A copy of this test program owns a backend and is then killed, as a crashed or force-quit host would be.</summary>
    private static async Task HostTerminationEndsTheChild(Action<bool, string> check, string folder)
    {
        var port = FreePorts(1);
        var config = Path.Combine(folder, "killed", "config.json");
        Directory.CreateDirectory(Path.GetDirectoryName(config)!);
        File.WriteAllText(config, $"{{\"backend\":{{\"port\":{port}}}}}");
        var info = new ProcessStartInfo(Environment.ProcessPath!) { UseShellExecute = false, RedirectStandardOutput = true };
        info.ArgumentList.Add(HoldBackendMode);
        info.ArgumentList.Add(config);
        using var host = Process.Start(info)!;
        var reported = await host.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(60));
        check(reported == port.ToString(), $"The helper host started its backend on {port} (reported {reported}).");
        check(!CanBind(port), "The backend holds its port while the host runs.");
        host.Kill(entireProcessTree: false);
        host.WaitForExit();
        check(await WaitUntil(() => CanBind(port), TimeSpan.FromSeconds(15)), "Killing the host ends its backend and releases the port.");
    }

    /// <summary>The helper process of <see cref="HostTerminationEndsTheChild"/>: owns a backend until it is killed.</summary>
    internal static async Task<int> HoldBackend(string configPath)
    {
        var backend = await BackendProcess.StartAsync(Launch(configPath), TimeSpan.FromSeconds(60));
        Console.WriteLine(backend.Port);
        await Task.Delay(Timeout.Infinite);
        return 0;
    }

    private static void SecondLaunchHandsOver(Action<bool, string> check)
    {
        var name = @"Local\endless-host-tests-" + Guid.NewGuid().ToString("N");
        using var first = SingleInstance.TryClaim(name);
        check(first is not null, "The first launch claims the session.");
        using var activated = new ManualResetEventSlim();
        first?.OnActivated(activated.Set);
        check(SingleInstance.TryClaim(name) is null, "A second launch is refused.");
        check(activated.Wait(TimeSpan.FromSeconds(5)), "A second launch brings the first one forward.");
    }

    // --- helpers ---

    private static string FindRepository()
    {
        for (var folder = new DirectoryInfo(AppContext.BaseDirectory); folder is not null; folder = folder.Parent)
            if (File.Exists(Path.Combine(folder.FullName, "VERSION")) && Directory.Exists(Path.Combine(folder.FullName, "backend")))
                return folder.FullName;
        throw new InvalidOperationException("The repository was not found above " + AppContext.BaseDirectory);
    }

    /// <summary>
    /// The first of <paramref name="count"/> consecutive ports that are free right now. They are taken from below the
    /// dynamic range (49152–65535 by default), which Windows hands out in sequence to outgoing connections: a port
    /// found there with port 0 is often taken by the next connection anyone opens, before the backend binds it.
    /// Ports in excluded ranges (Hyper-V, WSL) fail to bind and are skipped.
    /// </summary>
    internal static int FreePorts(int count)
    {
        const int Lowest = 20000, Highest = 45000;
        for (var attempt = 0; attempt < 200; attempt++)
        {
            var first = Random.Shared.Next(Lowest, Highest - count);
            if (Enumerable.Range(first, count).All(port => CanBind(port) && CanBind(port, IPAddress.Any))) return first;
        }
        throw new InvalidOperationException($"No {count} free consecutive ports between {Lowest} and {Highest}.");
    }

    internal static Socket Listen(int port, IPAddress? address = null)
    {
        var socket = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);
        socket.Bind(new IPEndPoint(address ?? IPAddress.Loopback, port));
        socket.Listen();
        return socket;
    }

    internal static bool CanBind(int port, IPAddress? address = null)
    {
        try
        {
            using var socket = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp) { ExclusiveAddressUse = true };
            socket.Bind(new IPEndPoint(address ?? IPAddress.Loopback, port));
            return true;
        }
        catch (SocketException) { return false; }
    }

    internal static bool CanConnect(int port)
    {
        try
        {
            using var client = new TcpClient();
            client.Connect(IPAddress.Loopback, port);
            return true;
        }
        catch (SocketException) { return false; }
    }

    internal static async Task<bool> WaitUntil(Func<bool> condition, TimeSpan limit)
    {
        var watch = Stopwatch.StartNew();
        while (watch.Elapsed < limit)
        {
            if (condition()) return true;
            await Task.Delay(100);
        }
        return condition();
    }
}
