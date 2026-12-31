using System.IO.Pipes;
using System.Text;
using Microsoft.Extensions.Logging;

namespace SQLStudio.Logging;

/// <summary>One small UTF-8 event per connection, restricted to this Windows user.</summary>
public sealed class LoggingReceiver : IDisposable
{
    private readonly CancellationTokenSource _stop = new();
    private readonly Task _listener;

    public LoggingReceiver(Guid instance, ILogger logger)
    {
        // Make the first pipe available before returning to the caller.
        _listener = ListenAsync(instance, logger, _stop.Token);
    }

    private static async Task ListenAsync(Guid instance, ILogger logger, CancellationToken stop)
    {
        while (!stop.IsCancellationRequested)
        {
            try
            {
                using var pipe = new NamedPipeServerStream($"SQLStudio2-Logs-{instance:N}", PipeDirection.InOut, 1,
                    PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly,
                    inBufferSize: 4096, outBufferSize: 1);
                await pipe.WaitForConnectionAsync(stop).ConfigureAwait(false);
                using CancellationTokenSource timeout = CancellationTokenSource.CreateLinkedTokenSource(stop);
                timeout.CancelAfter(TimeSpan.FromSeconds(2));
                // A short-lived client must not close before Windows completes the accept (ERROR_NO_DATA).
                // Signal readiness before the client sends its single frame and closes the stream.
                await pipe.WriteAsync("R"u8.ToArray(), timeout.Token).ConfigureAwait(false);
                byte[] buffer = new byte[513];
                int count = 0;
                while (count < buffer.Length)
                {
                    int read = await pipe.ReadAsync(buffer.AsMemory(count), timeout.Token).ConfigureAwait(false);
                    if (read == 0)
                        break;

                    count += read;
                }

                if (count < buffer.Length)
                    Diagnostics.Receive(logger, "Python", Encoding.UTF8.GetString(buffer, 0, count));
            }
            catch (OperationCanceledException)
            {
                // Incomplete message or host shutdown.
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                System.Diagnostics.Trace.TraceWarning("Logging pipe unavailable ({0:X8}).", error.HResult);
                await Task.Delay(250).ConfigureAwait(false);
            }
        }
    }

    public void Dispose()
    {
        _stop.Cancel();
        _listener.GetAwaiter().GetResult();
        _stop.Dispose();
    }
}
