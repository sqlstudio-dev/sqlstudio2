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

using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Buffers.Text;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace EndlessControl.Windows;

/// <summary>How to start the backend: the interpreter, backend/desktop_backend.py and the per-user config.json.</summary>
internal sealed record BackendLaunch(string Python, string Script, string ConfigPath, IReadOnlyList<string> ExtraArguments)
{
    internal static readonly TimeSpan DefaultReadyTimeout = TimeSpan.FromSeconds(60);

    /// <summary>
    /// The backend installed beside the app (backend/desktop_backend.py with backend/app), or the folder named by
    /// ENDLESS_BACKEND_DIR; null for a development build without one, whose backend is started separately.
    /// </summary>
    internal static BackendLaunch? Resolve(string configPath, string? baseDirectory = null)
    {
        var configured = Environment.GetEnvironmentVariable("ENDLESS_BACKEND_DIR");
        var folder = string.IsNullOrWhiteSpace(configured)
            ? Path.Combine(baseDirectory ?? AppContext.BaseDirectory, "backend") : configured;
        var script = Path.Combine(folder, "desktop_backend.py");
        if (!File.Exists(script) || !File.Exists(Path.Combine(folder, "app", "main.py"))) return null;
        return new BackendLaunch(AssistantPipe.PythonExecutable(baseDirectory), script, configPath, []);
    }

    /// <summary>ENDLESS_BACKEND_READY_TIMEOUT in seconds (1 to 600) when set, otherwise 60 seconds.</summary>
    internal static TimeSpan ReadyTimeout() =>
        int.TryParse(Environment.GetEnvironmentVariable("ENDLESS_BACKEND_READY_TIMEOUT"), out var seconds) && seconds is >= 1 and <= 600
            ? TimeSpan.FromSeconds(seconds) : DefaultReadyTimeout;
}

/// <summary>Start-up failed. <see cref="Reason"/>: the backend's reason, or exited, timeout, protocol or launch_failed.</summary>
internal sealed class BackendStartException(string reason, string message, string? logPath = null) : Exception(message)
{
    internal string Reason { get; } = reason;
    internal string? LogPath { get; } = logPath;
}

/// <summary>
/// The backend child this host owns. It is started with a fresh launch identifier on stdin and accepted only when its
/// own stdout reports that identifier. stdin stays open as the child's lifeline; a kill-on-close job object ends the
/// child, and anything it started, even when the host itself is terminated.
/// </summary>
internal sealed class BackendProcess : IDisposable
{
    private const int MaxReportLength = 65536;
    private static readonly TimeSpan ShutdownGrace = TimeSpan.FromSeconds(5);

    private readonly Process _process;
    private readonly JobObject _job;
    private readonly TaskCompletionSource _exited = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private bool _disposed;

    private BackendProcess(Process process, JobObject job, int port, string credential, string? configError)
    {
        Credential = credential;
        _process = process;
        _job = job;
        Port = port;
        ConfigError = configError;
        _process.EnableRaisingEvents = true;
        _process.Exited += (_, _) => _exited.TrySetResult();
        if (_process.HasExited) _exited.TrySetResult();
    }

    internal int Port { get; }
    internal Uri BaseAddress => new($"http://127.0.0.1:{Port}/");
    /// <summary>
    /// This launch's credential: every API request must carry it in X-Endless-Credential. Given only to the trusted page,
    /// never put in a URL, a log or config.json.
    /// </summary>
    internal string Credential { get; }

    /// <summary>
    /// The script the host runs at the start of every document: on the trusted page's origin only, it defines
    /// window.__ENDLESS_DESKTOP__ with this backend's address and credential (web/src/api/apiRuntime.ts), read-only.
    /// </summary>
    internal string PageScript(Uri trustedOrigin)
    {
        var origin = JsonSerializer.Serialize(trustedOrigin.GetLeftPart(UriPartial.Authority));
        var config = JsonSerializer.Serialize(new { apiUrl = $"http://127.0.0.1:{Port}", credential = Credential });
        // protocol + host rather than location.origin, which WebKit may report as "null" for an app URL scheme; the
        // same check in every host.
        return $"(() => {{ if (location.protocol + '//' + location.host !== {origin}) return; " +
               $"Object.defineProperty(window, '__ENDLESS_DESKTOP__', {{ value: Object.freeze({config}) }}); }})();";
    }
    /// <summary>Why the port could not be saved to config.json; the backend runs regardless.</summary>
    internal string? ConfigError { get; }
    internal int ProcessId => _process.Id;
    /// <summary>Completes when the child ends, including when <see cref="Dispose"/> ends it.</summary>
    internal Task Exited => _exited.Task;

    internal static async Task<BackendProcess> StartAsync(BackendLaunch launch, TimeSpan readyTimeout, CancellationToken cancellation = default)
    {
        var info = new ProcessStartInfo(launch.Python)
        {
            UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
            WorkingDirectory = Path.GetDirectoryName(launch.Script)!,
        };
        info.ArgumentList.Add("-I");
        info.ArgumentList.Add(launch.Script);
        info.ArgumentList.Add("--config");
        info.ArgumentList.Add(launch.ConfigPath);
        foreach (var argument in launch.ExtraArguments) info.ArgumentList.Add(argument);

        var job = JobObject.CreateKillOnClose();
        Process process;
        try
        {
            process = Process.Start(info) ?? throw new BackendStartException("launch_failed", "The backend could not be started.");
        }
        catch (Exception ex) when (ex is Win32Exception or InvalidOperationException)
        {
            job.Dispose();
            throw new BackendStartException("launch_failed", $"The backend's Python runtime could not be started ({launch.Python}): {ex.Message}");
        }

        try
        {
            job.Assign(process);
            // The child logs to its own file too; stderr is drained so it never blocks.
            process.ErrorDataReceived += (_, line) => { if (line.Data is not null) Debug.WriteLine("backend: " + line.Data); };
            process.BeginErrorReadLine();
            process.StandardInput.NewLine = "\n";
            var instance = Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();
            var credential = Base64Url.EncodeToString(RandomNumberGenerator.GetBytes(32));
            await process.StandardInput.WriteLineAsync(JsonSerializer.Serialize(new { instance, credential }));
            await process.StandardInput.FlushAsync(cancellation);

            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
            timeout.CancelAfter(readyTimeout);
            string? line;
            try { line = await process.StandardOutput.ReadLineAsync(timeout.Token); }
            catch (OperationCanceledException) when (!cancellation.IsCancellationRequested)
            {
                throw new BackendStartException("timeout", $"The backend did not become ready within {readyTimeout.TotalSeconds:0} seconds.");
            }
            if (line is null)
            {
                var exited = process.WaitForExit(ShutdownGrace);
                throw new BackendStartException("exited", exited
                    ? $"The backend stopped during start-up (exit code {process.ExitCode})."
                    : "The backend closed its report channel during start-up.");
            }
            var report = ParseReport(line, instance);
            if (report.Event == "error")
                throw new BackendStartException(report.Reason ?? "startup_failed", report.Message ?? "The backend could not start.", report.Log);
            return new BackendProcess(process, job, report.Port, credential, report.ConfigError);
        }
        catch
        {
            Stop(process, job);
            throw;
        }
    }

    internal sealed record Report(string Event, int Port, string? Reason, string? Message, string? Log, string? ConfigError);

    /// <summary>The child's one report; anything malformed, or carrying another launch's identifier, is refused.</summary>
    internal static Report ParseReport(string line, string instance)
    {
        try
        {
            if (line.Length > MaxReportLength) throw new FormatException("too long");
            using var document = JsonDocument.Parse(line);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("instance", out var id) ||
                id.ValueKind != JsonValueKind.String || id.GetString() != instance)
                throw new FormatException("not this launch");
            static string? Text(JsonElement root, string name) =>
                root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
            var kind = Text(root, "event");
            if (kind == "error") return new Report(kind, 0, Text(root, "reason"), Text(root, "message"), Text(root, "log"), null);
            if (kind != "ready" || !root.TryGetProperty("port", out var port) || !port.TryGetInt32(out var number) || number is < 1 or > 65535)
                throw new FormatException("no port");
            return new Report(kind, number, null, null, null, Text(root, "configError"));
        }
        catch (Exception ex) when (ex is JsonException or FormatException or InvalidOperationException)
        {
            throw new BackendStartException("protocol", "The backend's start-up report was not recognized.");
        }
    }

    /// <summary>Closes the lifeline so the backend shuts down cleanly, then ends whatever is left.</summary>
    private static void Stop(Process process, JobObject job)
    {
        try
        {
            try { process.StandardInput.Close(); }
            catch (IOException) { /* The child is already gone. */ }
            if (!process.WaitForExit(ShutdownGrace)) process.Kill(entireProcessTree: true);
        }
        catch (Exception ex) when (ex is InvalidOperationException or Win32Exception) { /* Already exited. */ }
        finally
        {
            job.Dispose();
            process.Dispose();
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        Stop(_process, _job);
    }
}

/// <summary>A job object that ends every process in it when its last handle closes, including when the host dies.</summary>
internal sealed class JobObject : IDisposable
{
    private const int ExtendedLimitInformation = 9;
    private const uint KillOnJobClose = 0x2000;
    private readonly SafeFileHandle _handle;

    private JobObject(SafeFileHandle handle) => _handle = handle;

    internal static JobObject CreateKillOnClose()
    {
        var handle = CreateJobObjectW(IntPtr.Zero, null);
        if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastPInvokeError());
        var limits = new ExtendedLimits { Basic = new BasicLimits { LimitFlags = KillOnJobClose } };
        if (!SetInformationJobObject(handle, ExtendedLimitInformation, ref limits, Marshal.SizeOf<ExtendedLimits>()))
        {
            var error = Marshal.GetLastPInvokeError();
            handle.Dispose();
            throw new Win32Exception(error);
        }
        return new JobObject(handle);
    }

    internal void Assign(Process process)
    {
        if (!AssignProcessToJobObject(_handle, process.SafeHandle)) throw new Win32Exception(Marshal.GetLastPInvokeError());
    }

    public void Dispose() => _handle.Dispose();

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits Basic;
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateJobObjectW(IntPtr attributes, string? name);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int infoClass, ref ExtendedLimits info, int length);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, SafeProcessHandle process);
}
