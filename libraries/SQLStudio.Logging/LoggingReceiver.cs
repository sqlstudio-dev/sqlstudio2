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
        _listener = Task.Run(() => ListenAsync(instance, logger, _stop.Token));
    }

    private static async Task ListenAsync(Guid instance, ILogger logger, CancellationToken stop)
    {
        while (!stop.IsCancellationRequested)
        {
            try
            {
                using var pipe = new NamedPipeServerStream($"SQLStudio2-Logs-{instance:N}", PipeDirection.In, 1,
                    PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly,
                    inBufferSize: 4096, outBufferSize: 0);
                await pipe.WaitForConnectionAsync(stop);
                using CancellationTokenSource timeout = CancellationTokenSource.CreateLinkedTokenSource(stop);
                timeout.CancelAfter(TimeSpan.FromSeconds(2));
                byte[] buffer = new byte[513];
                int count = 0;
                while (count < buffer.Length)
                {
                    int read = await pipe.ReadAsync(buffer.AsMemory(count), timeout.Token);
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
                System.Diagnostics.Trace.TraceWarning("Logging pipe unavailable.");
                await Task.Delay(250);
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
