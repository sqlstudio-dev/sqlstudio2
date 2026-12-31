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
using Microsoft.Extensions.Logging;
using SQLStudio.Logging;
using SQLStudio.Logging.Storage;
using System.IO.Pipes;
using System.Text;
using System.Text.Json.Nodes;

internal static class Program
{
    private static int _failures;

    private static void Check(bool condition, string message)
    {
        if (condition)
            return;

        _failures++;
        Console.Error.WriteLine("FAIL: " + message);
    }

    private static int Main(string[] args)
    {
        if (args is [BackendTests.HoldBackendMode, var config]) return BackendTests.HoldBackend(config).GetAwaiter().GetResult();
        GeometryTests();
        WorkspaceTests();
        LoggingTests();
        WebViewProfileTests();
        AssistantTests().GetAwaiter().GetResult();
        BundledRuntimeTests();
        BackendTests.Run(Check).GetAwaiter().GetResult();
        DesktopTests.Run(Check).GetAwaiter().GetResult();
        if (_failures > 0)
            return 1;

        Console.WriteLine("PASS: window geometry, workspace.json, diagnostics, the WebView2 profile of earlier builds, isolated assistant pipes, the bundled runtime, the owned backend and the desktop app.");
        return 0;
    }

    private static void LoggingTests()
    {
        using DirectoryInfoScope folder = new();
        var options = new LoggingOptions
        {
            MinimumLevel = LogLevel.Warning,
            Categories = new() { ["Connections"] = LogLevel.Information }
        };
        options.Save(folder.Path);
        var files = new LogFiles(folder.Path, LoggingOptions.Read(folder.Path));
        Guid operation = Guid.NewGuid();
        string frame = System.Text.Json.JsonSerializer.Serialize(new
        {
            eventName = "ConnectionOpenRequested",
            operationId = operation
        });
        var probe = new ProbeSink();
        using (var logging = new LoggingService(options, "test", files.Configure,
            destination => destination.Sink(probe), _ => throw new IOException("unavailable")))
        {
            ILogger logger = logging.Factory.CreateLogger("Test");
            logger.Record("ApplicationStarting");
            logger.Record("WorkspaceReadFailed", exception: new IOException("password=secret"));
            Check(Diagnostics.Receive(logger, "Web", frame), "Accept a catalogued web event.");
            Check(!Diagnostics.Receive(logger, "Python", frame), "The transport owns the source.");
            Check(!Diagnostics.Receive(logger, "Web", frame.Insert(1, "\"password\":\"secret\",")), "Reject unknown fields.");
            Check(!Diagnostics.Receive(logger, "Web", "{"), "Reject incomplete frames.");
            using var receiver = new LoggingReceiver(logging.InstanceId, logger);
            SendPythonFrame(logging.InstanceId, frame.Replace("ConnectionOpenRequested", "ConnectionOpened"));
            Check(SpinWait.SpinUntil(() => files.Files().Any(file =>
            {
                using FileStream stream = file.Open(FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                using var reader = new StreamReader(stream);
                return reader.ReadToEnd().Contains("ConnectionOpened");
            }), 3000), "Receive a Python pipe event.");
            Check(files.ReadPage(DateTimeOffset.UtcNow.AddMinutes(-1), DateTimeOffset.UtcNow.AddMinutes(1))
                .Entries.Any(item => item.GetProperty("eventName").GetString() == "ConnectionOpened"),
                "Time filtering includes an active log before its writer closes.");
            logging.Apply(options with { Enabled = false });
            logger.Record("UnhandledException");
        }

        Check(files.Files().Single().Name.Contains($"-Desktop-{Environment.ProcessId}."), "Readable desktop name.");
        string[] lines = File.ReadAllLines(files.Files().Single().FullName);
        Check(probe.Count == 3, "An unavailable destination cannot disable another plug-in.");
        Check(lines.Length == 3, "Filters and shutdown flush apply to all transports.");
        Check(!lines.Any(line => line.Contains("secret")), "Exception messages are excluded.");
        JsonNode[] events = lines.Select(line => JsonNode.Parse(line)!).ToArray();
        Check(events.Count(item => item["operationId"]?.GetValue<Guid>() == operation) == 2, "Correlate a session.");
        Check(events.Any(item => item["eventId"]?.GetValue<int>() == 3001), "Stable numeric event ID.");
        File.AppendAllText(files.Files().Single().FullName, "{");
        Check(files.RecentEvents().Any(item => item.GetProperty("operationId").ToString() == operation.ToString()), "The viewer tolerates a partial final line.");
        string unrelated = Path.Combine(files.Folder, "other.jsonl");
        File.WriteAllText(unrelated, "unrelated");
        string archive = Path.Combine(folder.Path, "test.zip");
        files.Export(archive);
        using (System.IO.Compression.ZipArchive zip = System.IO.Compression.ZipFile.OpenRead(archive))
            Check(zip.Entries.Count == 1, "Export only application logs.");
        files.Cleanup(clear: true);
        Check(!files.Files().Any() && File.Exists(unrelated), "Clear only application logs.");

        string legacy = Path.Combine(files.Folder, $"SQLStudio2-{Guid.NewGuid():N}-20260101.jsonl");
        File.WriteAllText(legacy, lines[0]);
        Check(files.RecentEvents().Length == 1, "Read legacy JSONL files.");
        DateTimeOffset start = DateTimeOffset.Parse("2026-03-01T15:00:00Z");
        File.WriteAllLines(legacy, Enumerable.Range(0, 3200).Select(index =>
            System.Text.Json.JsonSerializer.Serialize(new { timestamp = start.AddSeconds(index), index })));
        LogPage first = files.ReadPage(start, start.AddSeconds(1500));
        LogPage second = files.ReadPage(start, start.AddSeconds(1500), first.Next);
        Check(first.Next != null && second.Next == null &&
            first.Entries.Concat(second.Entries).Select(item => item.GetProperty("index").GetInt32())
                .SequenceEqual(Enumerable.Range(0, 1500).Reverse()), "Time filter and paging span blocks without gaps.");
        files.Cleanup(clear: true);

        var dynamicFiles = new LogFiles(folder.Path, options with { FileEnabled = false });
        var independent = new ProbeSink();
        using (var logging = new LoggingService(options, "test", dynamicFiles.Configure, sink => sink.Sink(independent)))
        {
            ILogger logger = logging.Factory.CreateLogger("Load");
            logger.Record("ConnectionOpened");
        }

        Check(independent.Count == 1 && !dynamicFiles.Files().Any(), "File switch is independent of other plugins.");
        using (var logging = new LoggingService(options, "test", dynamicFiles.Configure))
        using (var sync = new LoggingSettingsMonitor(folder.Path, logging, dynamicFiles))
        {
            sync.Save(options with { Subfolder = "session" });
            ILogger logger = logging.Factory.CreateLogger("Test");
            logger.Record("ConnectionOpened");
            Check(SpinWait.SpinUntil(() => dynamicFiles.Files().Any(), 3000), "Logging enabled without restart.");
            (options with { Subfolder = "second" }).Save(folder.Path);
            Check(SpinWait.SpinUntil(() => logging.Options.Subfolder == "second", 3500), "Observe an external update.");
            logger.Record("ConnectionOpened");
        }

        Check(dynamicFiles.RecentEvents().Length == 1, "New events use the updated folder.");
        var rolling = new LogFiles(folder.Path, options with { MaxFileSizeMB = 1 });
        int count = int.TryParse(Environment.GetEnvironmentVariable("SQLSTUDIO_LOG_STRESS"), out int total) ? total : 4000;
        long dropped;
        using (var logging = new LoggingService(options, "test", rolling.Configure))
        {
            ILogger logger = logging.Factory.CreateLogger("Test");
            Parallel.For(0, count, _ => logger.Record("ConnectionOpened", Guid.NewGuid()));
            dropped = logging.Dropped;
        }
        FileInfo[] parts = rolling.Files().ToArray();
        int written = parts.Sum(file => File.ReadLines(file.FullName).Count());
        Console.WriteLine($"Desktop diagnostics: {written} written, {dropped} dropped.");
        Check(parts.Length > 1 && written + dropped == count && (count > 10000 || dropped == 0),
            "Rolling by size accounts for all events.");
        parts[0].LastWriteTimeUtc = DateTime.UtcNow.AddDays(-20);
        rolling.Cleanup();
        Check(rolling.Files().Count() == parts.Length - 1, "Expired files are removed across instances.");
    }

    private static void SendPythonFrame(Guid instance, string frame)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        using var client = new NamedPipeClientStream(".", $"SQLStudio2-Logs-{instance:N}",
            PipeDirection.InOut, PipeOptions.Asynchronous);
        client.Connect(3000);
        byte[] ready = new byte[1];
        client.ReadExactlyAsync(ready, timeout.Token).AsTask().GetAwaiter().GetResult();
        if (ready[0] != (byte)'R')
            throw new InvalidDataException("Expected the logging receiver's ready byte.");

        client.Write(Encoding.UTF8.GetBytes(frame));
    }

    private sealed class ProbeSink : Serilog.Core.ILogEventSink
    {
        public int Count { get; private set; }
        public void Emit(Serilog.Events.LogEvent entry) => Count++;
    }

    private sealed class DirectoryInfoScope : IDisposable
    {
        public string Path { get; } = Directory.CreateTempSubdirectory("sqlstudio-logs-").FullName;
        public void Dispose() => Directory.Delete(Path, recursive: true);
    }

    private static async Task AssistantTests()
    {
        string? previous = Environment.GetEnvironmentVariable("ENDLESS_ASSISTANT_TEST_PROVIDER");
        Environment.SetEnvironmentVariable("ENDLESS_ASSISTANT_TEST_PROVIDER", "1");
        try
        {
            using var first = new AssistantPipe();
            using var second = new AssistantPipe();
            static async Task<JsonNode> Send(AssistantPipe pipe, string op, object args)
            {
                string frame = System.Text.Json.JsonSerializer.Serialize(new
                {
                    id = "test",
                    op,
                    args
                });
                return JsonNode.Parse(await pipe.RequestAsync(frame))!;
            }

            var target = new
            {
                kind = "model",
                workspace = "tab",
                document = "model"
            };
            JsonNode opened = await Send(first, "open", new
            {
                provider = "fixture",
                target
            });
            string session = opened["events"]![0]!["session"]!.GetValue<string>();
            JsonNode start = await Send(first, "start", new
            {
                session,
                target,
                revision = 0,
                prompt = "hello"
            });
            JsonNode read = start["events"]![1]!;
            string turn = read["turn"]!.GetValue<string>();
            string call = read["call"]!.GetValue<string>();
            var answer = new
            {
                session,
                turn,
                call,
                target,
                revision = 0,
                result = new
                {
                    tables = new[] { "shop.products" }
                }
            };
            JsonNode refused = await Send(second, "toolResult", answer);
            Check(refused["error"]!.GetValue<string>() == "unknown_session", "A different window cannot answer this call.");
            JsonNode suggestion = await Send(first, "toolResult", answer);
            Check(suggestion["events"]![1]!["type"]!.GetValue<string>() == "proposal", "The owning window receives a proposal.");
            Check(suggestion["events"]![1]!["tool"]!.GetValue<string>() == "propose_model_changes", "A model target proposes model changes.");
            JsonNode cancelled = await Send(first, "cancel", new
            {
                target,
                session,
                turn
            });
            Check(cancelled["events"]![0]!["status"]!.GetValue<string>() == "cancelled", "Cancellation completes a pending turn.");
        }
        finally
        {
            Environment.SetEnvironmentVariable("ENDLESS_ASSISTANT_TEST_PROVIDER", previous);
        }
    }

    // The assistant helper runs on the runtime installed beside the app, wherever the app is and whatever the cwd.
    private static void BundledRuntimeTests()
    {
        var previous = Environment.GetEnvironmentVariable("ENDLESS_ASSISTANT_PYTHON");
        var folder = Path.Combine(Path.GetTempPath(), "endless host runtime " + Guid.NewGuid().ToString("N"));
        try
        {
            Environment.SetEnvironmentVariable("ENDLESS_ASSISTANT_PYTHON", null);
            Check(AssistantPipe.PythonExecutable(folder) == "python.exe", "Without a bundled runtime the host falls back to python.exe.");
            var bundled = Path.Combine(folder, "runtime", "python.exe");
            Directory.CreateDirectory(Path.GetDirectoryName(bundled)!);
            File.WriteAllBytes(bundled, []);
            Check(AssistantPipe.PythonExecutable(folder) == bundled, "The bundled runtime is used when it is installed.");
            Check(BackendLaunch.Resolve("config.json", folder) is null, "A development build without an installed backend owns none.");
            Directory.CreateDirectory(Path.Combine(folder, "backend", "app"));
            File.WriteAllText(Path.Combine(folder, "backend", "desktop_backend.py"), "");
            File.WriteAllText(Path.Combine(folder, "backend", "app", "main.py"), "");
            var launch = BackendLaunch.Resolve("config.json", folder);
            Check(launch?.Python == bundled && launch.Script == Path.Combine(folder, "backend", "desktop_backend.py"),
                "The installed backend is started on the bundled runtime.");
            Environment.SetEnvironmentVariable("ENDLESS_ASSISTANT_PYTHON", @"C:\dev\python.exe");
            Check(AssistantPipe.PythonExecutable(folder) == @"C:\dev\python.exe", "ENDLESS_ASSISTANT_PYTHON overrides the bundled runtime.");
        }
        finally
        {
            Environment.SetEnvironmentVariable("ENDLESS_ASSISTANT_PYTHON", previous);
            if (Directory.Exists(folder)) Directory.Delete(folder, recursive: true);
        }
    }

    // The main window's remembered geometry, on displays that come and go.
    private static void GeometryTests()
    {
        var laptop = new Rectangle(0, 0, 1536, 824);
        var external = new Rectangle(1536, -200, 2560, 1400);
        var saved = new WindowGeometry(new Rectangle(1800, 50, 1600, 950), true);
        Check(WindowGeometry.Parse(JsonNode.Parse(saved.ToJson("DISPLAY2").ToJsonString())) == saved, "Geometry survives saving and loading.");
        foreach (string bad in new[] { "{}", "{\"x\":1,\"y\":1,\"width\":5,\"height\":900}", "{\"x\":\"1\",\"y\":1,\"width\":500,\"height\":900}", "{\"x\":1e9,\"y\":1,\"width\":500,\"height\":900}", "[]" })
            Check(WindowGeometry.Parse(JsonNode.Parse(bad)) is null, "Implausible geometry is ignored: " + bad);
        Check(WindowGeometry.Parse(null) is null, "Missing geometry is ignored.");

        Check(WindowGeometry.Fit(saved.Bounds, [laptop, external]) == saved.Bounds, "A window on a connected display stays.");
        Check(laptop.Contains(WindowGeometry.Fit(saved.Bounds, [laptop])), "A window of a disconnected display moves into the remaining one and fits it.");
        Check(laptop.Contains(WindowGeometry.Fit(new Rectangle(100, -500, 800, 600), [laptop])), "A title bar above the display is brought back.");
        var straddling = new Rectangle(1300, 100, 900, 600);
        Check(WindowGeometry.Fit(straddling, [laptop, external]) == straddling, "A window across two displays stays.");
        Check(WindowGeometry.Fit(new Rectangle(0, 0, 5000, 5000), [laptop]).Size == laptop.Size, "A window never exceeds its display.");
    }

    private static void WorkspaceTests()
    {
        string folder = Path.Combine(Path.GetTempPath(), "endless-control-host-tests-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new WorkspaceStore(Path.Combine(folder, "nested", "workspace.json"));
            Check(store.Load().Count == 0, "A missing workspace reads as empty.");

            Check(store.Save("other", new JsonObject { ["kept"] = true }), "A section is written, creating the folder.");
            var geometry = new WindowGeometry(new Rectangle(10, 20, 900, 700), false);
            Check(store.Save("mainWindow", geometry.ToJson("DISPLAY1")), "The main window is written.");
            JsonObject loaded = store.Load();
            Check(WindowGeometry.Parse(loaded["mainWindow"]) == geometry, "The main window survives a round trip.");
            Check(loaded["other"]?["kept"]?.GetValue<bool>() == true, "Writing one section keeps the others.");
            Check(!File.Exists(store.FilePath + ".tmp"), "No temporary file is left behind.");

            File.WriteAllText(store.FilePath, "{ not json");
            Check(store.Load().Count == 0, "A damaged workspace reads as empty.");
            File.WriteAllText(store.FilePath, "[1, 2]");
            Check(store.Load().Count == 0, "A workspace that is not an object reads as empty.");
            Check(store.Save("mainWindow", geometry.ToJson("DISPLAY1")) && WindowGeometry.Parse(store.Load()["mainWindow"]) == geometry,
                "A damaged workspace is replaced on the next save.");

            // Earlier builds kept workspace.json in EndlessControl: read until the new file exists, never written.
            var previous = Path.Combine(folder, "EndlessControl", "workspace.json");
            Directory.CreateDirectory(Path.GetDirectoryName(previous)!);
            File.WriteAllText(previous, "{\"mainWindow\":" + geometry.ToJson("DISPLAY1").ToJsonString() + "}");
            var moved = new WorkspaceStore(Path.Combine(folder, "SQLStudio2", "workspace.json"), previous);
            Check(WindowGeometry.Parse(moved.Load()["mainWindow"]) == geometry, "The window place of earlier builds is kept.");
            Check(moved.Save("other", new JsonObject { ["kept"] = true }) && moved.Load()["mainWindow"] is not null && File.Exists(moved.FilePath),
                "The first save writes the new file with the earlier sections.");
            File.WriteAllText(previous, "{}");
            Check(moved.Load()["mainWindow"] is not null, "Once the new file exists, the earlier one is not read.");
        }
        finally
        {
            if (Directory.Exists(folder)) Directory.Delete(folder, recursive: true);
        }
    }

    private static void WebViewProfileTests()
    {
        var folder = Path.Combine(Path.GetTempPath(), "endless-control-host-tests-" + Guid.NewGuid().ToString("N"));
        try
        {
            var previous = Path.Combine(folder, "EndlessControl", "WebView2");
            var current = Path.Combine(folder, "SQLStudio2", "WebView2");
            Check(WebViewProfile.Prepare(current, previous) == current && !Directory.Exists(current),
                "Without an earlier profile, the new folder is used and left for WebView2 to create.");

            // An earlier profile: page storage comes along, caches do not, and the original stays as it was.
            var storage = Path.Combine("EBWebView", "Default", "Local Storage", "leveldb", "000003.log");
            var cache = Path.Combine("EBWebView", "Default", "Cache", "Cache_Data", "data_0");
            foreach (var (path, text) in new[] { (storage, "editor tabs"), (cache, "cached"), ("Local State", "{}") })
            {
                Directory.CreateDirectory(Path.GetDirectoryName(Path.Combine(previous, path))!);
                File.WriteAllText(Path.Combine(previous, path), text);
            }
            Check(WebViewProfile.Prepare(current, previous) == current, "The copied profile is used.");
            Check(File.Exists(Path.Combine(current, storage)) && File.ReadAllText(Path.Combine(current, storage)) == "editor tabs",
                "Page storage of earlier builds is copied.");
            Check(File.Exists(Path.Combine(current, "Local State")), "Profile files outside the storage folders are copied.");
            Check(!Directory.Exists(Path.Combine(current, "EBWebView", "Default", "Cache")), "Caches are not copied.");
            Check(File.Exists(Path.Combine(previous, storage)) && File.Exists(Path.Combine(previous, cache)), "The earlier profile is unchanged.");
            Check(!Directory.Exists(current + ".migrating"), "No staging folder is left.");

            // Once the new profile exists it is used as it is, so storage written since is never replaced.
            File.WriteAllText(Path.Combine(current, storage), "newer tabs");
            Check(WebViewProfile.Prepare(current, previous) == current && File.ReadAllText(Path.Combine(current, storage)) == "newer tabs",
                "The new profile is never copied over again.");

            // A copy that fails (an earlier build still holds a file) uses the earlier profile in place and leaves nothing.
            Directory.Delete(current, recursive: true);
            Directory.CreateDirectory(current + ".migrating");
            File.WriteAllText(Path.Combine(current + ".migrating", "partial"), "from a crash");
            using (new FileStream(Path.Combine(previous, storage), FileMode.Open, FileAccess.ReadWrite, FileShare.None))
            {
                Check(WebViewProfile.Prepare(current, previous) == previous, "A failed copy uses the earlier profile in place.");
            }
            Check(!Directory.Exists(current) && !Directory.Exists(current + ".migrating"), "A failed copy leaves no new or staging folder.");
            Check(WebViewProfile.Prepare(current, previous) == current && File.Exists(Path.Combine(current, storage)),
                "The copy is tried again on the next start.");
        }
        finally
        {
            if (Directory.Exists(folder))
                Directory.Delete(folder, recursive: true);
        }
    }
}
