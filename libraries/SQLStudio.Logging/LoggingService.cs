using Microsoft.Extensions.Logging;
using Serilog;
using Serilog.Configuration;
using Serilog.Events;
using Serilog.Sinks.Async;

namespace SQLStudio.Logging;

/// <summary>Each registered destination owns its queue. Disposing the factory drains them.</summary>
public sealed class LoggingService : IDisposable
{
    private sealed class QueueMonitor : IAsyncLogEventSinkMonitor
    {
        private IAsyncLogEventSinkInspector? _inspector;
        public long Dropped => _inspector?.DroppedMessagesCount ?? 0;
        public void StartMonitoring(IAsyncLogEventSinkInspector inspector) => _inspector = inspector;
        public void StopMonitoring(IAsyncLogEventSinkInspector inspector) => _inspector = null;
    }

    private readonly List<QueueMonitor> _monitors = [];
    private volatile LoggingOptions _options;
    public LoggingOptions Options => _options;
    public Guid InstanceId { get; } = Guid.NewGuid();
    public ILoggerFactory Factory { get; }
    public long Dropped => _monitors.Sum(monitor => monitor.Dropped);

    public LoggingService(LoggingOptions options, string version, params Action<LoggerSinkConfiguration>[] destinations)
    {
        _options = options;
        var configuration = new LoggerConfiguration();
        configuration.MinimumLevel.Verbose()
            .Enrich.WithProperty("InstanceId", InstanceId)
            .Enrich.WithProperty("ApplicationVersion", version)
            .Filter.ByIncludingOnly(Accept);

        foreach (Action<LoggerSinkConfiguration> destination in destinations)
        {
            var monitor = new QueueMonitor();
            try
            {
                configuration.WriteTo.Async(destination, bufferSize: 10000, monitor: monitor);
                _monitors.Add(monitor);
            }
            catch (Exception error)
            {
                // An unavailable plug-in must not prevent startup or disable the other destinations.
                System.Diagnostics.Trace.TraceWarning("Log sink initialization failed: {0}", error.GetType().Name);
            }
        }

        Factory = LoggerFactory.Create(builder => builder.SetMinimumLevel(LogLevel.Trace)
            .AddSerilog(configuration.CreateLogger(), dispose: true));
    }

    public void Apply(LoggingOptions options) => _options = options;

    private bool Accept(LogEvent entry)
    {
        LogEventPropertyValue? property = entry.Properties.GetValueOrDefault("Category") ??
            entry.Properties.GetValueOrDefault("SourceContext");
        string category = property is ScalarValue { Value: string name }
            ? name : "Application";
        return _options.Allows(category, (LogLevel)entry.Level);
    }

    public void Dispose() => Factory.Dispose();
}
