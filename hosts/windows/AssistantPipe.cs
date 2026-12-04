using System.Diagnostics;
using System.Text;

namespace EndlessControl.Windows;

// Each trusted page gets its own child. Only the fixed helper receives page data, on stdin.
internal sealed class AssistantPipe : IDisposable
{
    private Process? child;
    private bool pending;
    private bool closed;

    internal async Task<string> RequestAsync(string body)
    {
        if (closed || pending || Encoding.UTF8.GetByteCount(body) > 65535 || body.Contains('\n') || body.Contains('\r'))
            throw new InvalidOperationException("Assistant request unavailable.");
        pending = true;
        try
        {
            if (child is null)
            {
                var python = Environment.GetEnvironmentVariable("ENDLESS_ASSISTANT_PYTHON");
                var info = new ProcessStartInfo(python ?? "python.exe")
                {
                    UseShellExecute = false, CreateNoWindow = true,
                    RedirectStandardInput = true, RedirectStandardOutput = true,
                    StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8
                };
                info.ArgumentList.Add("-I");
                info.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, "backend", "assistant_helper.py"));
                child = Process.Start(info) ?? throw new InvalidOperationException("Python unavailable.");
                child.StandardInput.NewLine = "\n";
            }
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            await child.StandardInput.WriteLineAsync(body.AsMemory(), timeout.Token);
            await child.StandardInput.FlushAsync(timeout.Token);
            return await child.StandardOutput.ReadLineAsync(timeout.Token) ?? throw new EndOfStreamException();
        }
        catch { Stop(); throw; }
        finally { pending = false; }
    }

    private void Stop()
    {
        var process = child;
        child = null;
        if (process is null) return;
        try { if (!process.HasExited) process.Kill(entireProcessTree: true); }
        catch (InvalidOperationException) { /* Already exited. */ }
        finally { process.Dispose(); }
    }

    public void Dispose() { closed = true; Stop(); }
}
