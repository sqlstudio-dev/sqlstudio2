using System.Diagnostics;
using System.Text;
using Microsoft.Extensions.Logging;
using SQLStudio.Logging;

namespace EndlessControl.Windows;

// Each trusted page gets its own child. Only the fixed helper receives page data, on stdin.
internal sealed class AssistantPipe(ILogger? logger = null) : IDisposable
{
    private Process? _child;
    private bool _pending;
    private bool _closed;

    internal async Task<string> RequestAsync(string body)
    {
        if (_closed || _pending || Encoding.UTF8.GetByteCount(body) > 65535 || body.Contains('\n') || body.Contains('\r'))
            throw new InvalidOperationException("Assistant request unavailable.");
        _pending = true;
        try
        {
            if (_child is null)
            {
                var info = new ProcessStartInfo(PythonExecutable())
                {
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardInput = true,
                    RedirectStandardOutput = true,
                    StandardInputEncoding = new UTF8Encoding(false),
                    StandardOutputEncoding = Encoding.UTF8
                };
                info.ArgumentList.Add("-I");
                info.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, "backend", "assistant_helper.py"));
                _child = Process.Start(info) ?? throw new InvalidOperationException("Python unavailable.");
                _child.StandardInput.NewLine = "\n";
                logger?.Record("AssistantStarted");
            }
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            await _child.StandardInput.WriteLineAsync(body.AsMemory(), timeout.Token);
            await _child.StandardInput.FlushAsync(timeout.Token);
            return await _child.StandardOutput.ReadLineAsync(timeout.Token) ?? throw new EndOfStreamException();
        }
        catch (Exception error)
        {
            logger?.Record("AssistantFailed", exception: error);
            Stop();
            throw;
        }
        finally
        {
            _pending = false;
        }
    }

    /// <summary>
    /// ENDLESS_ASSISTANT_PYTHON when set (development), else the private runtime installed beside the app
    /// (runtime/python.exe), else python.exe from PATH for a development build without one.
    /// </summary>
    internal static string PythonExecutable(string? baseDirectory = null)
    {
        string? configured = Environment.GetEnvironmentVariable("ENDLESS_ASSISTANT_PYTHON");
        if (!string.IsNullOrWhiteSpace(configured))
            return configured;

        string bundled = Path.Combine(baseDirectory ?? AppContext.BaseDirectory, "runtime", "python.exe");
        return File.Exists(bundled) ? bundled : "python.exe";
    }

    private void Stop()
    {
        Process? process = _child;
        _child = null;
        if (process is null)
            return;

        try
        {
            if (!process.HasExited)
                process.Kill(entireProcessTree: true);
        }
        catch (InvalidOperationException)
        {
            // Already exited.
        }
        finally
        {
            process.Dispose();
        }
    }

    public void Dispose() { _closed = true; Stop(); }
}
